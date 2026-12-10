-- Migration: 20261105150000_complete_consultation_atomic_workflow.sql
-- Description:
-- 1. SEC-01 & SEC-03: Update RLS policies for prescription_items, invoices, and invoice_items:
--    - Allow DOCTOR role to delete prescription items for prescriptions assigned to their doctor profile in that clinic (while active).
--    - Allow DOCTOR role to insert invoices and invoice items for appointments assigned to their doctor profile in that clinic.
-- 2. Concurrency & Idempotency: Add unique index on invoices(clinic_id, appointment_id) to guarantee no duplicate invoices can exist for an appointment.
-- 3. Atomic Finalization: Implement public.complete_doctor_consultation RPC (SECURITY DEFINER)
--    that validates caller permissions, prescription immutability, state-machine transitions, persists prescription items
--    prior to finalization, creates billing, and commits all related tables in a single atomic transaction.

-- ============================================================================
-- 1. Unique constraint to prevent duplicate invoices per appointment
-- ============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_clinic_appointment_unique
ON public.invoices (clinic_id, appointment_id)
WHERE appointment_id IS NOT NULL;

-- ============================================================================
-- 2. Doctor RLS policies for prescription items and invoices
-- ============================================================================

-- A. prescription_items: allow DOCTOR to delete items on their own active prescriptions
DROP POLICY IF EXISTS prescription_items_delete ON public.prescription_items;
CREATE POLICY prescription_items_delete ON public.prescription_items
FOR DELETE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.prescriptions p
    WHERE p.id = prescription_id
      AND (
        private.has_clinic_role(p.clinic_id, ARRAY['OWNER']::public.member_role[])
        OR (
          private.has_clinic_role(p.clinic_id, ARRAY['DOCTOR']::public.member_role[])
          AND EXISTS (
            SELECT 1 FROM public.doctor_profiles dp
            WHERE dp.id = p.doctor_profile_id
              AND dp.user_id = (SELECT auth.uid())
              AND dp.clinic_id = p.clinic_id
              AND dp.status = 'ACTIVE'
          )
        )
        OR private.is_platform_admin()
      )
  )
);

-- B. invoices: allow DOCTOR to insert invoices for their own appointments
DROP POLICY IF EXISTS invoices_insert ON public.invoices;
CREATE POLICY invoices_insert ON public.invoices
FOR INSERT TO authenticated
WITH CHECK (
  private.has_clinic_role(clinic_id, ARRAY['OWNER','STAFF']::public.member_role[])
  OR (
    private.has_clinic_role(clinic_id, ARRAY['DOCTOR']::public.member_role[])
    AND appointment_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.appointments a
      JOIN public.doctor_profiles dp ON dp.id = a.doctor_profile_id
      WHERE a.id = invoices.appointment_id
        AND a.clinic_id = invoices.clinic_id
        AND dp.user_id = (SELECT auth.uid())
        AND dp.clinic_id = invoices.clinic_id
        AND dp.status = 'ACTIVE'
    )
  )
  OR private.is_platform_admin()
);

-- C. invoice_items: allow DOCTOR to insert line items for their own appointment invoices
DROP POLICY IF EXISTS invoice_items_insert ON public.invoice_items;
CREATE POLICY invoice_items_insert ON public.invoice_items
FOR INSERT TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.id = invoice_id
      AND (
        private.has_clinic_role(i.clinic_id, ARRAY['OWNER','STAFF']::public.member_role[])
        OR (
          private.has_clinic_role(i.clinic_id, ARRAY['DOCTOR']::public.member_role[])
          AND i.appointment_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.appointments a
            JOIN public.doctor_profiles dp ON dp.id = a.doctor_profile_id
            WHERE a.id = i.appointment_id
              AND a.clinic_id = i.clinic_id
              AND dp.user_id = (SELECT auth.uid())
              AND dp.clinic_id = i.clinic_id
              AND dp.status = 'ACTIVE'
          )
        )
        OR private.is_platform_admin()
      )
  )
);

-- ============================================================================
-- 3. Atomic Complete Consultation RPC
-- ============================================================================

CREATE OR REPLACE FUNCTION public.complete_doctor_consultation(
  p_clinic_id uuid,
  p_appointment_id uuid,
  p_chief_complaint text DEFAULT NULL,
  p_assessment text DEFAULT NULL,
  p_clinical_notes text DEFAULT NULL,
  p_follow_up_date date DEFAULT NULL,
  p_follow_up_notes text DEFAULT NULL,
  p_prescription_instructions text DEFAULT NULL,
  p_medications jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_role public.member_role;
  v_caller_doctor_id uuid;
  v_appointment public.appointments%ROWTYPE;
  v_consultation public.consultations%ROWTYPE;
  v_prescription public.prescriptions%ROWTYPE;
  v_queue public.queue_entries%ROWTYPE;
  v_queue_id uuid;
  v_queue_doctor_id uuid;
  v_queue_date date;
  v_next_queue public.queue_entries%ROWTYPE;
  v_old_queue_status public.queue_status;
  v_queue_transitioned boolean := false;
  v_invoice public.invoices%ROWTYPE;
  v_invoice_created boolean := false;
  v_fee numeric(12,2) := 500;
  v_inv_subtotal numeric(12,2) := 0;
  v_has_unpriced_meds boolean := false;
  v_inv_status public.invoice_status := 'ISSUED';
  v_inv_number text;
  v_med jsonb;
  v_med_name text;
  v_med_instructions text;
  v_med_price numeric(12,2);
  v_med_qty numeric(12,2);
BEGIN
  -- 1. Caller Authentication
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = v_user AND status = 'ACTIVE' AND platform_role = 'USER'
  ) THEN
    RAISE EXCEPTION 'Active user profile required.' USING ERRCODE = '42501';
  END IF;

  -- 2. Clinic Operational Status Check
  IF NOT public.clinic_is_operational(p_clinic_id) THEN
    RAISE EXCEPTION 'Clinic is not currently operational.' USING ERRCODE = '42501';
  END IF;

  -- 3. Membership & Role Verification (Only OWNER or DOCTOR can finalize consultation)
  SELECT cm.role INTO v_role
  FROM public.clinic_members cm
  WHERE cm.clinic_id = p_clinic_id
    AND cm.user_id = v_user
    AND cm.status = 'ACTIVE'::public.member_status;

  IF NOT FOUND OR v_role NOT IN ('OWNER'::public.member_role, 'DOCTOR'::public.member_role) THEN
    RAISE EXCEPTION 'Access is unavailable for this clinic.' USING ERRCODE = '42501';
  END IF;

  -- 4. Mandatory Clinical Assessment Check
  IF p_assessment IS NULL OR btrim(p_assessment) = '' THEN
    RAISE EXCEPTION 'Diagnosis/Assessment is required to complete the consultation.' USING ERRCODE = '22023';
  END IF;

  -- 5. Read Appointment & Linked Queue entry WITHOUT row locks to derive lock key
  SELECT a.id, a.doctor_profile_id, a.patient_id
  INTO v_appointment.id, v_appointment.doctor_profile_id, v_appointment.patient_id
  FROM public.appointments a
  WHERE a.id = p_appointment_id AND a.clinic_id = p_clinic_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appointment not found.' USING ERRCODE = 'P0002';
  END IF;

  SELECT qe.id, qe.doctor_profile_id, qe.queue_date
  INTO v_queue_id, v_queue_doctor_id, v_queue_date
  FROM public.queue_entries qe
  WHERE qe.clinic_id = p_clinic_id AND qe.appointment_id = p_appointment_id;

  v_queue_doctor_id := COALESCE(v_queue_doctor_id, v_appointment.doctor_profile_id);
  v_queue_date := COALESCE(v_queue_date, CURRENT_DATE);

  -- 6. Hierarchy Step 1: Acquire shared transaction-level advisory lock FIRST
  -- Uses identical key hashing as call_next_queue_patient and transition_queue_entry
  IF v_queue_doctor_id IS NOT NULL AND v_queue_date IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtext(p_clinic_id::text),
      hashtext(v_queue_doctor_id::text || ':' || v_queue_date::text)
    );
  END IF;

  -- 7. Hierarchy Step 2: Row-level Lock on Queue Entry (if queue entry exists)
  IF v_queue_id IS NOT NULL THEN
    SELECT * INTO v_queue
    FROM public.queue_entries
    WHERE id = v_queue_id AND clinic_id = p_clinic_id
    FOR UPDATE;

    -- Revalidate ownership and lock key under the locked row
    IF (v_queue.doctor_profile_id IS DISTINCT FROM v_queue_doctor_id OR v_queue.queue_date IS DISTINCT FROM v_queue_date) THEN
      RAISE EXCEPTION 'Concurrent modification detected on queue entry assignment. Please retry.'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  -- 8. Hierarchy Step 3: Row-level Lock on Appointment
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id AND clinic_id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appointment not found.' USING ERRCODE = 'P0002';
  END IF;

  -- 9. Doctor profile assignment check (if caller is DOCTOR)
  IF v_role = 'DOCTOR'::public.member_role THEN
    SELECT dp.id INTO v_caller_doctor_id
    FROM public.doctor_profiles dp
    WHERE dp.clinic_id = p_clinic_id AND dp.user_id = v_user AND dp.status = 'ACTIVE';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Active doctor profile not found for this clinic.' USING ERRCODE = '42501';
    END IF;

    IF v_appointment.doctor_profile_id IS DISTINCT FROM v_caller_doctor_id THEN
      RAISE EXCEPTION 'Unauthorized: Doctor can only modify consultations assigned to their own profile.' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- 10. Hierarchy Step 4: Row-level Lock on Consultation
  SELECT * INTO v_consultation
  FROM public.consultations
  WHERE appointment_id = p_appointment_id AND clinic_id = p_clinic_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_role = 'DOCTOR'::public.member_role AND v_consultation.doctor_profile_id IS DISTINCT FROM v_caller_doctor_id THEN
      RAISE EXCEPTION 'Unauthorized: Doctor can only modify consultations assigned to their own profile.' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF v_appointment.doctor_profile_id IS NULL THEN
      RAISE EXCEPTION 'Appointment has no assigned doctor profile.' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.consultations (
      clinic_id, patient_id, doctor_profile_id, appointment_id, status
    ) VALUES (
      p_clinic_id, v_appointment.patient_id, v_appointment.doctor_profile_id, p_appointment_id, 'IN_PROGRESS'::public.consultation_status
    ) RETURNING * INTO v_consultation;
  END IF;

  -- 11. Hierarchy Step 5: Row-level Lock on Prescription
  SELECT * INTO v_prescription
  FROM public.prescriptions
  WHERE consultation_id = v_consultation.id AND clinic_id = p_clinic_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_role = 'DOCTOR'::public.member_role AND v_prescription.doctor_profile_id IS DISTINCT FROM v_caller_doctor_id THEN
      RAISE EXCEPTION 'Unauthorized: Doctor can only modify prescriptions assigned to their own profile.' USING ERRCODE = '42501';
    END IF;
  ELSE
    INSERT INTO public.prescriptions (
      clinic_id, patient_id, doctor_profile_id, consultation_id, prescription_date, status
    ) VALUES (
      p_clinic_id, v_appointment.patient_id, v_consultation.doctor_profile_id, v_consultation.id, CURRENT_DATE, 'ACTIVE'::public.prescription_status
    ) RETURNING * INTO v_prescription;
  END IF;

  -- 9. Repeated click / Idempotency check & Inconsistent State Detection:
  -- A. If both are COMPLETED: require invoice to exist; do not silently return success if invoice is missing
  IF v_consultation.status = 'COMPLETED'::public.consultation_status AND v_prescription.status = 'COMPLETED'::public.prescription_status THEN
    SELECT * INTO v_invoice
    FROM public.invoices
    WHERE clinic_id = p_clinic_id AND appointment_id = p_appointment_id;

    IF v_invoice.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'consultation', to_jsonb(v_consultation),
        'prescription', to_jsonb(v_prescription),
        'invoice', to_jsonb(v_invoice),
        'nextQueueEntry', null,
        'already_completed', true
      );
    ELSE
      RAISE EXCEPTION 'Inconsistent record state: Consultation is completed but billing invoice is missing.' USING ERRCODE = '22023';
    END IF;
  -- B. Inconsistent state: consultation completed but prescription is not finalized
  ELSIF v_consultation.status = 'COMPLETED'::public.consultation_status AND v_prescription.status != 'COMPLETED'::public.prescription_status THEN
    RAISE EXCEPTION 'Inconsistent clinical record state: consultation is completed but prescription is not finalized.' USING ERRCODE = '22023';
  -- C. Inconsistent state: prescription finalized but consultation is not completed
  ELSIF v_prescription.status = 'COMPLETED'::public.prescription_status AND v_consultation.status != 'COMPLETED'::public.consultation_status THEN
    RAISE EXCEPTION 'Inconsistent clinical record state: prescription is finalized but consultation is not completed.' USING ERRCODE = '22023';
  END IF;

  -- 10. Validate Medications Payload BEFORE any writes
  IF p_medications IS NOT NULL THEN
    IF jsonb_typeof(p_medications) != 'array' THEN
      RAISE EXCEPTION 'Medications payload must be a JSON array.' USING ERRCODE = '22023';
    END IF;

    FOR v_med IN SELECT * FROM jsonb_array_elements(p_medications)
    LOOP
      IF jsonb_typeof(v_med) != 'object' THEN
        RAISE EXCEPTION 'Each medication item must be a JSON object.' USING ERRCODE = '22023';
      END IF;

      v_med_name := btrim(COALESCE(v_med->>'medicine_name', v_med->>'name', ''));
      IF v_med_name = '' THEN
        RAISE EXCEPTION 'Medicine name is required for each medication.' USING ERRCODE = '22023';
      END IF;

      -- Validate unit_price if supplied
      IF v_med->>'unit_price' IS NOT NULL AND btrim(v_med->>'unit_price') <> '' THEN
        IF v_med->>'unit_price' !~ '^\s*[0-9]+(\.[0-9]+)?\s*$' THEN
          RAISE EXCEPTION 'Medication unit price must be a valid non-negative number.' USING ERRCODE = '22023';
        END IF;
      END IF;

      -- Validate quantity if supplied
      IF v_med->>'quantity' IS NOT NULL AND btrim(v_med->>'quantity') <> '' THEN
        IF v_med->>'quantity' !~ '^\s*[0-9]+(\.[0-9]+)?\s*$' THEN
          RAISE EXCEPTION 'Medication quantity must be a valid positive number.' USING ERRCODE = '22023';
        END IF;
        IF (v_med->>'quantity')::numeric <= 0 THEN
          RAISE EXCEPTION 'Medication quantity must be greater than zero.' USING ERRCODE = '22023';
        END IF;
      END IF;


    END LOOP;
  END IF;

  -- 11. Persist Prescription Items BEFORE Finalization (while prescription is still ACTIVE)
  DELETE FROM public.prescription_items
  WHERE prescription_id = v_prescription.id;

  IF p_medications IS NOT NULL AND jsonb_array_length(p_medications) > 0 THEN
    FOR v_med IN SELECT * FROM jsonb_array_elements(p_medications)
    LOOP
      v_med_name := btrim(COALESCE(v_med->>'medicine_name', v_med->>'name', ''));
      v_med_instructions := COALESCE(v_med->>'instructions', '');
      IF v_med->>'meal_timing' IS NOT NULL AND btrim(v_med->>'meal_timing') <> '' THEN
        IF v_med_instructions <> '' THEN
          v_med_instructions := (v_med->>'meal_timing') || ' ' || chr(183) || ' ' || v_med_instructions;
        ELSE
          v_med_instructions := v_med->>'meal_timing';
        END IF;
      END IF;

      INSERT INTO public.prescription_items (
        prescription_id,
        medicine_name,
        dosage,
        frequency,
        duration,
        instructions
      ) VALUES (
        v_prescription.id,
        v_med_name,
        NULLIF(btrim(COALESCE(v_med->>'dosage', '')), ''),
        COALESCE(NULLIF(btrim(v_med->>'frequency'), ''), '1-0-1'),
        NULLIF(btrim(COALESCE(v_med->>'duration', '')), ''),
        NULLIF(btrim(v_med_instructions), '')
      );
    END LOOP;
  END IF;

  -- 12. Finalize Prescription (Status = COMPLETED)
  UPDATE public.prescriptions
  SET status = 'COMPLETED'::public.prescription_status,
      instructions = NULLIF(btrim(p_prescription_instructions), ''),
      updated_at = clock_timestamp()
  WHERE id = v_prescription.id
  RETURNING * INTO v_prescription;

  -- 13. Finalize Consultation (Status = COMPLETED)
  UPDATE public.consultations
  SET status = 'COMPLETED'::public.consultation_status,
      assessment = btrim(p_assessment),
      chief_complaint = NULLIF(btrim(p_chief_complaint), ''),
      clinical_notes = NULLIF(btrim(p_clinical_notes), ''),
      follow_up_date = p_follow_up_date,
      follow_up_notes = NULLIF(btrim(p_follow_up_notes), ''),
      completed_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE id = v_consultation.id
  RETURNING * INTO v_consultation;

  -- 14. Finalize Appointment (Status = COMPLETED)
  UPDATE public.appointments
  SET status = 'COMPLETED'::public.appointment_status,
      updated_at = clock_timestamp()
  WHERE id = p_appointment_id
  RETURNING * INTO v_appointment;

  -- 18. Handle Queue Entry Safely (Sequential State Machine Transitions)
  -- Shared transaction advisory lock and v_queue FOR UPDATE lock were already acquired in Steps 6-7.
  IF v_queue.id IS NOT NULL AND v_queue.clinic_id = p_clinic_id THEN
    v_old_queue_status := v_queue.status;
    IF v_old_queue_status IN ('WAITING'::public.queue_status, 'CALLED'::public.queue_status, 'IN_CONSULTATION'::public.queue_status) THEN
      IF v_old_queue_status = 'WAITING'::public.queue_status THEN
          -- Step 1: WAITING -> CALLED
          UPDATE public.queue_entries
          SET status = 'CALLED'::public.queue_status,
              called_at = COALESCE(called_at, clock_timestamp())
          WHERE id = v_queue.id;

          INSERT INTO public.audit_logs (
            clinic_id, user_id, action, entity_type, entity_id, metadata
          ) VALUES (
            p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
            jsonb_build_object(
              'old_status', 'WAITING',
              'new_status', 'CALLED',
              'doctor_profile_id', v_queue.doctor_profile_id
            )
          );

          -- Step 2: CALLED -> IN_CONSULTATION
          UPDATE public.queue_entries
          SET status = 'IN_CONSULTATION'::public.queue_status,
              consultation_started_at = COALESCE(consultation_started_at, clock_timestamp())
          WHERE id = v_queue.id;

          INSERT INTO public.audit_logs (
            clinic_id, user_id, action, entity_type, entity_id, metadata
          ) VALUES (
            p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
            jsonb_build_object(
              'old_status', 'CALLED',
              'new_status', 'IN_CONSULTATION',
              'doctor_profile_id', v_queue.doctor_profile_id
            )
          );

          -- Step 3: IN_CONSULTATION -> COMPLETED
          UPDATE public.queue_entries
          SET status = 'COMPLETED'::public.queue_status,
              completed_at = clock_timestamp()
          WHERE id = v_queue.id
          RETURNING * INTO v_queue;

          INSERT INTO public.audit_logs (
            clinic_id, user_id, action, entity_type, entity_id, metadata
          ) VALUES (
            p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
            jsonb_build_object(
              'old_status', 'IN_CONSULTATION',
              'new_status', 'COMPLETED',
              'doctor_profile_id', v_queue.doctor_profile_id
            )
          );
          v_queue_transitioned := true;

        ELSIF v_old_queue_status = 'CALLED'::public.queue_status THEN
          -- Step 1: CALLED -> IN_CONSULTATION
          UPDATE public.queue_entries
          SET status = 'IN_CONSULTATION'::public.queue_status,
              consultation_started_at = COALESCE(consultation_started_at, clock_timestamp())
          WHERE id = v_queue.id;

          INSERT INTO public.audit_logs (
            clinic_id, user_id, action, entity_type, entity_id, metadata
          ) VALUES (
            p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
            jsonb_build_object(
              'old_status', 'CALLED',
              'new_status', 'IN_CONSULTATION',
              'doctor_profile_id', v_queue.doctor_profile_id
            )
          );

          -- Step 2: IN_CONSULTATION -> COMPLETED
          UPDATE public.queue_entries
          SET status = 'COMPLETED'::public.queue_status,
              completed_at = clock_timestamp()
          WHERE id = v_queue.id
          RETURNING * INTO v_queue;

          INSERT INTO public.audit_logs (
            clinic_id, user_id, action, entity_type, entity_id, metadata
          ) VALUES (
            p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
            jsonb_build_object(
              'old_status', 'IN_CONSULTATION',
              'new_status', 'COMPLETED',
              'doctor_profile_id', v_queue.doctor_profile_id
            )
          );
          v_queue_transitioned := true;

        ELSIF v_old_queue_status = 'IN_CONSULTATION'::public.queue_status THEN
          -- Step 1: IN_CONSULTATION -> COMPLETED
          UPDATE public.queue_entries
          SET status = 'COMPLETED'::public.queue_status,
              completed_at = clock_timestamp()
          WHERE id = v_queue.id
          RETURNING * INTO v_queue;

          INSERT INTO public.audit_logs (
            clinic_id, user_id, action, entity_type, entity_id, metadata
          ) VALUES (
            p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
            jsonb_build_object(
              'old_status', 'IN_CONSULTATION',
              'new_status', 'COMPLETED',
              'doctor_profile_id', v_queue.doctor_profile_id
            )
          );
          v_queue_transitioned := true;
        END IF;

        -- Auto-call next waiting patient for this doctor only if transitioned
        IF v_queue_transitioned AND v_queue.doctor_profile_id IS NOT NULL THEN
          -- Guard: Only call next patient if no patient is currently CALLED or IN_CONSULTATION for this doctor on this date
          -- Note: The transaction-level advisory lock is ALREADY held from Step 15b.
          IF NOT EXISTS (
            SELECT 1 FROM public.queue_entries
            WHERE clinic_id = p_clinic_id
              AND doctor_profile_id = v_queue.doctor_profile_id
              AND queue_date = v_queue.queue_date
              AND status IN ('CALLED'::public.queue_status, 'IN_CONSULTATION'::public.queue_status)
              AND id != v_queue.id
          ) THEN
            SELECT * INTO v_next_queue
            FROM public.queue_entries
            WHERE clinic_id = p_clinic_id
              AND doctor_profile_id = v_queue.doctor_profile_id
              AND queue_date = v_queue.queue_date
              AND status = 'WAITING'::public.queue_status
            ORDER BY queue_number ASC
            LIMIT 1
            FOR UPDATE;

            IF FOUND THEN
              UPDATE public.queue_entries
              SET status = 'CALLED'::public.queue_status,
                  called_at = clock_timestamp()
              WHERE id = v_next_queue.id
              RETURNING * INTO v_next_queue;

              INSERT INTO public.audit_logs (
                clinic_id, user_id, action, entity_type, entity_id, metadata
              ) VALUES (
                p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_next_queue.id,
                jsonb_build_object(
                  'old_status', 'WAITING',
                  'new_status', 'CALLED',
                  'doctor_profile_id', v_next_queue.doctor_profile_id
                )
              );
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

  -- 16. Create or Retrieve Clinic Invoice (Atomic check-and-insert to prevent duplicate bills)
  SELECT * INTO v_invoice
  FROM public.invoices
  WHERE clinic_id = p_clinic_id AND appointment_id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    v_invoice_created := true;
    SELECT COALESCE(consultation_fee, 500) INTO v_fee
    FROM public.doctor_profiles
    WHERE id = v_appointment.doctor_profile_id;
    IF v_fee IS NULL OR v_fee < 0 THEN
      v_fee := 500;
    END IF;

    v_inv_subtotal := v_fee;
    v_has_unpriced_meds := false;

    IF p_medications IS NOT NULL AND jsonb_array_length(p_medications) > 0 THEN
      FOR v_med IN SELECT * FROM jsonb_array_elements(p_medications)
      LOOP
        IF (v_med->>'unit_price') IS NOT NULL AND btrim(v_med->>'unit_price') <> '' THEN
          v_med_price := (v_med->>'unit_price')::numeric;
          v_med_qty := COALESCE(NULLIF((v_med->>'quantity')::numeric, 0), 1);
          v_inv_subtotal := v_inv_subtotal + (v_med_price * v_med_qty);
        ELSE
          v_has_unpriced_meds := true;
        END IF;
      END LOOP;
    END IF;

    IF v_has_unpriced_meds AND p_medications IS NOT NULL AND jsonb_array_length(p_medications) > 0 THEN
      v_inv_status := 'DRAFT'::public.invoice_status;
    ELSE
      v_inv_status := 'ISSUED'::public.invoice_status;
    END IF;

    v_inv_number := 'INV-' || to_char(clock_timestamp(), 'YYYYMMDD') || '-' || upper(substring(replace(gen_random_uuid()::text, '-', ''), 1, 6));

    INSERT INTO public.invoices (
      clinic_id,
      patient_id,
      appointment_id,
      invoice_number,
      status,
      subtotal,
      tax,
      discount,
      total_amount,
      amount_paid,
      amount_due,
      issued_at,
      created_by
    ) VALUES (
      p_clinic_id,
      v_appointment.patient_id,
      p_appointment_id,
      v_inv_number,
      v_inv_status,
      v_inv_subtotal,
      0,
      0,
      v_inv_subtotal,
      0,
      v_inv_subtotal,
      CASE WHEN v_inv_status = 'ISSUED'::public.invoice_status THEN clock_timestamp() ELSE NULL END,
      v_user
    ) RETURNING * INTO v_invoice;

    -- Insert Doctor Consultation Fee line item
    INSERT INTO public.invoice_items (
      invoice_id,
      description,
      quantity,
      unit_price,
      total
    ) VALUES (
      v_invoice.id,
      'Doctor Consultation Fee',
      1,
      v_fee,
      v_fee
    );

    -- Insert medication line items
    IF p_medications IS NOT NULL AND jsonb_array_length(p_medications) > 0 THEN
      FOR v_med IN SELECT * FROM jsonb_array_elements(p_medications)
      LOOP
        v_med_name := btrim(COALESCE(v_med->>'medicine_name', v_med->>'name', 'Medicine'));
        IF (v_med->>'unit_price') IS NOT NULL AND btrim(v_med->>'unit_price') <> '' THEN
          v_med_price := (v_med->>'unit_price')::numeric;
        ELSE
          v_med_price := 0;
        END IF;
        v_med_qty := COALESCE(NULLIF((v_med->>'quantity')::numeric, 0), 1);

        INSERT INTO public.invoice_items (
          invoice_id,
          description,
          quantity,
          unit_price,
          total
        ) VALUES (
          v_invoice.id,
          'Rx: ' || v_med_name || CASE WHEN v_med->>'dosage' IS NOT NULL AND btrim(v_med->>'dosage') <> '' THEN ' (' || btrim(v_med->>'dosage') || ')' ELSE '' END,
          v_med_qty,
          v_med_price,
          (v_med_price * v_med_qty)
        );
      END LOOP;
    END IF;
  END IF;

  -- 17. Audit Log
  INSERT INTO public.audit_logs (
    clinic_id,
    user_id,
    action,
    entity_type,
    entity_id,
    metadata
  ) VALUES (
    p_clinic_id,
    v_user,
    'CONSULTATION_COMPLETED',
    'consultations',
    v_consultation.id,
    jsonb_build_object(
      'appointment_id', p_appointment_id,
      'invoice_id', v_invoice.id,
      'prescription_id', v_prescription.id
    )
  );

  -- 18. Return Result Payload
  RETURN jsonb_build_object(
    'consultation', to_jsonb(v_consultation),
    'prescription', to_jsonb(v_prescription),
    'invoice', to_jsonb(v_invoice),
    'invoice_created', v_invoice_created,
    'nextQueueEntry', CASE WHEN v_next_queue.id IS NOT NULL THEN jsonb_build_object('id', v_next_queue.id, 'queue_number', v_next_queue.queue_number) ELSE null END
  );
END;
$fn$;

REVOKE ALL ON FUNCTION public.complete_doctor_consultation(uuid, uuid, text, text, text, date, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_doctor_consultation(uuid, uuid, text, text, text, date, text, text, jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.complete_doctor_consultation(uuid, uuid, text, text, text, date, text, text, jsonb) TO authenticated;

-- ============================================================================
-- 4. Atomic Call Next Queue Patient RPC (Receptionist / Staff / Owner Workflow)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.call_next_queue_patient(
  p_clinic_id uuid,
  p_doctor_profile_id uuid,
  p_queue_date date DEFAULT CURRENT_DATE
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_role public.member_role;
  v_active_entry public.queue_entries%ROWTYPE;
  v_next_waiting public.queue_entries%ROWTYPE;
BEGIN
  -- 1. Caller Authentication
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = v_user AND status = 'ACTIVE' AND platform_role = 'USER'
  ) THEN
    RAISE EXCEPTION 'Active user profile required.' USING ERRCODE = '42501';
  END IF;

  -- 2. Clinic Operational Status Check
  IF NOT public.clinic_is_operational(p_clinic_id) THEN
    RAISE EXCEPTION 'Clinic is not currently operational.' USING ERRCODE = '42501';
  END IF;

  -- 3. Role verification (OWNER or STAFF)
  SELECT cm.role INTO v_role
  FROM public.clinic_members cm
  WHERE cm.clinic_id = p_clinic_id
    AND cm.user_id = v_user
    AND cm.status = 'ACTIVE'::public.member_status;

  IF NOT FOUND OR v_role NOT IN ('OWNER'::public.member_role, 'STAFF'::public.member_role) THEN
    RAISE EXCEPTION 'Access is unavailable for this clinic.' USING ERRCODE = '42501';
  END IF;

  -- 4. Acquire shared transaction-level advisory lock on (clinic_id, doctor_profile_id, queue_date)
  PERFORM pg_advisory_xact_lock(
    hashtext(p_clinic_id::text),
    hashtext(p_doctor_profile_id::text || ':' || p_queue_date::text)
  );

  -- 5. Verify doctor has NO patient currently CALLED or IN_CONSULTATION
  SELECT * INTO v_active_entry
  FROM public.queue_entries
  WHERE clinic_id = p_clinic_id
    AND doctor_profile_id = p_doctor_profile_id
    AND queue_date = p_queue_date
    AND status IN ('CALLED'::public.queue_status, 'IN_CONSULTATION'::public.queue_status)
  LIMIT 1;

  IF FOUND THEN
    IF v_active_entry.status = 'IN_CONSULTATION'::public.queue_status THEN
      RAISE EXCEPTION 'Doctor already has a patient (Queue #%) currently in consultation. Please complete the current consultation before calling the next patient.', v_active_entry.queue_number
        USING ERRCODE = '22023';
    ELSE
      RAISE EXCEPTION 'Doctor already has a patient (Queue #%) called. Please proceed with consultation before calling another patient.', v_active_entry.queue_number
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- 6. Lock and fetch earliest WAITING queue entry
  SELECT * INTO v_next_waiting
  FROM public.queue_entries
  WHERE clinic_id = p_clinic_id
    AND doctor_profile_id = p_doctor_profile_id
    AND queue_date = p_queue_date
    AND status = 'WAITING'::public.queue_status
  ORDER BY queue_number ASC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- 7. Transition to CALLED
  UPDATE public.queue_entries
  SET status = 'CALLED'::public.queue_status,
      called_at = clock_timestamp()
  WHERE id = v_next_waiting.id
  RETURNING * INTO v_next_waiting;

  INSERT INTO public.audit_logs (
    clinic_id, user_id, action, entity_type, entity_id, metadata
  ) VALUES (
    p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_next_waiting.id,
    jsonb_build_object(
      'old_status', 'WAITING',
      'new_status', 'CALLED',
      'doctor_profile_id', p_doctor_profile_id
    )
  );

  RETURN to_jsonb(v_next_waiting);
END;
$fn$;

REVOKE ALL ON FUNCTION public.call_next_queue_patient(uuid, uuid, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.call_next_queue_patient(uuid, uuid, date) FROM anon;
GRANT EXECUTE ON FUNCTION public.call_next_queue_patient(uuid, uuid, date) TO authenticated;

-- ============================================================================
-- 5. Atomic Transition Queue Entry RPC (Unified Queue State Machine)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.transition_queue_entry(
  p_clinic_id uuid,
  p_queue_entry_id uuid,
  p_new_status public.queue_status
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_role public.member_role;
  v_queue public.queue_entries%ROWTYPE;
  v_active_entry public.queue_entries%ROWTYPE;
  v_doc public.doctor_profiles%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_old_status public.queue_status;
  v_lock_doctor_id uuid;
  v_lock_queue_date date;
BEGIN
  -- 1. Caller Authentication
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = v_user AND status = 'ACTIVE' AND platform_role = 'USER'
  ) THEN
    RAISE EXCEPTION 'Active user profile required.' USING ERRCODE = '42501';
  END IF;

  -- 2. Clinic Operational Status Check
  IF NOT public.clinic_is_operational(p_clinic_id) THEN
    RAISE EXCEPTION 'Clinic is not currently operational.' USING ERRCODE = '42501';
  END IF;

  -- 3. Role verification (OWNER, STAFF, or DOCTOR)
  SELECT cm.role INTO v_role
  FROM public.clinic_members cm
  WHERE cm.clinic_id = p_clinic_id
    AND cm.user_id = v_user
    AND cm.status = 'ACTIVE'::public.member_status;

  IF NOT FOUND OR v_role NOT IN ('OWNER'::public.member_role, 'STAFF'::public.member_role, 'DOCTOR'::public.member_role) THEN
    RAISE EXCEPTION 'Access is unavailable for this clinic.' USING ERRCODE = '42501';
  END IF;

  -- 4. Initial read of queue entry to identify doctor and date for lock
  SELECT * INTO v_queue
  FROM public.queue_entries
  WHERE id = p_queue_entry_id AND clinic_id = p_clinic_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Queue entry not found.' USING ERRCODE = 'P0002';
  END IF;

  v_old_status := v_queue.status;
  v_lock_doctor_id := v_queue.doctor_profile_id;
  v_lock_queue_date := v_queue.queue_date;

  -- 5. Doctor authorization guard
  IF v_role = 'DOCTOR'::public.member_role THEN
    SELECT * INTO v_doc
    FROM public.doctor_profiles
    WHERE user_id = v_user AND clinic_id = p_clinic_id AND status = 'ACTIVE'::public.doctor_status;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Active doctor profile not found for this clinic.' USING ERRCODE = '42501';
    END IF;

    IF v_queue.doctor_profile_id IS DISTINCT FROM v_doc.id THEN
      RAISE EXCEPTION 'Unauthorized: Doctor can only transition queue entries assigned to their own profile.' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- 6. Acquire shared transaction-level advisory lock BEFORE acquiring row lock
  IF v_lock_doctor_id IS NOT NULL AND v_lock_queue_date IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtext(p_clinic_id::text),
      hashtext(v_lock_doctor_id::text || ':' || v_lock_queue_date::text)
    );
  END IF;

  -- 7. Lock and re-read queue entry under advisory lock
  SELECT * INTO v_queue
  FROM public.queue_entries
  WHERE id = p_queue_entry_id AND clinic_id = p_clinic_id
  FOR UPDATE;

  -- Drift protection: compare doctor_profile_id and queue_date against lock values
  IF (v_queue.doctor_profile_id IS DISTINCT FROM v_lock_doctor_id OR v_queue.queue_date IS DISTINCT FROM v_lock_queue_date) THEN
    RAISE EXCEPTION 'Concurrent modification detected on queue entry assignment. Please retry.'
      USING ERRCODE = '40001';
  END IF;

  -- Idempotency: if already in target status, return immediately
  IF v_queue.status = p_new_status THEN
    RETURN to_jsonb(v_queue);
  END IF;

  -- 8. Enforce queue state machine
  IF v_queue.status = 'WAITING'::public.queue_status AND p_new_status NOT IN ('CALLED'::public.queue_status, 'CANCELLED'::public.queue_status) THEN
    RAISE EXCEPTION 'Cannot transition queue from % to %.', v_queue.status, p_new_status USING ERRCODE = '22023';
  ELSIF v_queue.status = 'CALLED'::public.queue_status AND p_new_status NOT IN ('IN_CONSULTATION'::public.queue_status, 'SKIPPED'::public.queue_status, 'CANCELLED'::public.queue_status) THEN
    RAISE EXCEPTION 'Cannot transition queue from % to %.', v_queue.status, p_new_status USING ERRCODE = '22023';
  ELSIF v_queue.status = 'IN_CONSULTATION'::public.queue_status AND p_new_status NOT IN ('COMPLETED'::public.queue_status, 'SKIPPED'::public.queue_status, 'CANCELLED'::public.queue_status) THEN
    RAISE EXCEPTION 'Cannot transition queue from % to %.', v_queue.status, p_new_status USING ERRCODE = '22023';
  ELSIF v_queue.status = 'SKIPPED'::public.queue_status AND p_new_status NOT IN ('WAITING'::public.queue_status, 'CALLED'::public.queue_status, 'CANCELLED'::public.queue_status) THEN
    RAISE EXCEPTION 'Cannot transition queue from % to %.', v_queue.status, p_new_status USING ERRCODE = '22023';
  ELSIF v_queue.status IN ('COMPLETED'::public.queue_status, 'CANCELLED'::public.queue_status) THEN
    RAISE EXCEPTION 'Cannot transition queue from % to %.', v_queue.status, p_new_status USING ERRCODE = '22023';
  END IF;

  -- 9. Prevent duplicate CALLED or IN_CONSULTATION entries for this doctor on this date
  IF p_new_status IN ('CALLED'::public.queue_status, 'IN_CONSULTATION'::public.queue_status) THEN
    SELECT * INTO v_active_entry
    FROM public.queue_entries
    WHERE clinic_id = p_clinic_id
      AND doctor_profile_id = v_queue.doctor_profile_id
      AND queue_date = v_queue.queue_date
      AND status IN ('CALLED'::public.queue_status, 'IN_CONSULTATION'::public.queue_status)
      AND id <> v_queue.id
    LIMIT 1;

    IF FOUND THEN
      IF v_active_entry.status = 'IN_CONSULTATION'::public.queue_status THEN
        RAISE EXCEPTION 'Doctor already has a patient (Queue #%) currently in consultation. Please complete the current consultation before calling or consulting another patient.', v_active_entry.queue_number
          USING ERRCODE = '22023';
      ELSE
        RAISE EXCEPTION 'Doctor already has a patient (Queue #%) called. Please proceed with consultation before calling or consulting another patient.', v_active_entry.queue_number
          USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  -- 10. Apply state updates & appointment synchronization
  IF p_new_status = 'CALLED'::public.queue_status THEN
    UPDATE public.queue_entries
    SET status = p_new_status, called_at = v_now
    WHERE id = v_queue.id
    RETURNING * INTO v_queue;
  ELSIF p_new_status = 'IN_CONSULTATION'::public.queue_status THEN
    UPDATE public.queue_entries
    SET status = p_new_status, consultation_started_at = v_now
    WHERE id = v_queue.id
    RETURNING * INTO v_queue;

    IF v_queue.appointment_id IS NOT NULL THEN
      UPDATE public.appointments
      SET status = 'IN_PROGRESS'::public.appointment_status
      WHERE id = v_queue.appointment_id AND clinic_id = p_clinic_id;
    END IF;
  ELSIF p_new_status = 'COMPLETED'::public.queue_status THEN
    UPDATE public.queue_entries
    SET status = p_new_status, completed_at = v_now
    WHERE id = v_queue.id
    RETURNING * INTO v_queue;

    IF v_queue.appointment_id IS NOT NULL THEN
      UPDATE public.appointments
      SET status = 'COMPLETED'::public.appointment_status
      WHERE id = v_queue.appointment_id AND clinic_id = p_clinic_id;
    END IF;
  ELSIF p_new_status = 'CANCELLED'::public.queue_status THEN
    UPDATE public.queue_entries
    SET status = p_new_status
    WHERE id = v_queue.id
    RETURNING * INTO v_queue;

    IF v_queue.appointment_id IS NOT NULL THEN
      UPDATE public.appointments
      SET status = 'NO_SHOW'::public.appointment_status
      WHERE id = v_queue.appointment_id
        AND clinic_id = p_clinic_id
        AND status NOT IN ('CANCELLED'::public.appointment_status, 'COMPLETED'::public.appointment_status);
    END IF;
  ELSE
    UPDATE public.queue_entries
    SET status = p_new_status
    WHERE id = v_queue.id
    RETURNING * INTO v_queue;
  END IF;

  -- 11. Audit Log
  INSERT INTO public.audit_logs (
    clinic_id, user_id, action, entity_type, entity_id, metadata
  ) VALUES (
    p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
    jsonb_build_object(
      'old_status', v_old_status,
      'new_status', p_new_status,
      'doctor_profile_id', v_queue.doctor_profile_id
    )
  );

  RETURN to_jsonb(v_queue);
END;
$fn$;

REVOKE ALL ON FUNCTION public.transition_queue_entry(uuid, uuid, public.queue_status) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transition_queue_entry(uuid, uuid, public.queue_status) FROM anon;
GRANT EXECUTE ON FUNCTION public.transition_queue_entry(uuid, uuid, public.queue_status) TO authenticated;

-- ============================================================================
-- 6. Atomic Cancel Appointment RPC (Atomic Appointment + Queue Cancellation)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.cancel_appointment_atomic(
  p_clinic_id uuid,
  p_appointment_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_role public.member_role;
  v_caller_doctor_id uuid;
  v_appointment public.appointments%ROWTYPE;
  v_queue public.queue_entries%ROWTYPE;
  v_queue_doctor_id uuid;
  v_queue_date date;
  v_notes text;
BEGIN
  -- 1. Caller Authentication
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = v_user AND status = 'ACTIVE' AND platform_role = 'USER'
  ) THEN
    RAISE EXCEPTION 'Active user profile required.' USING ERRCODE = '42501';
  END IF;

  -- 2. Clinic Operational Status Check
  IF NOT public.clinic_is_operational(p_clinic_id) THEN
    RAISE EXCEPTION 'Clinic is not currently operational.' USING ERRCODE = '42501';
  END IF;

  -- 3. Membership & Role Verification (OWNER, STAFF, or DOCTOR)
  SELECT cm.role INTO v_role
  FROM public.clinic_members cm
  WHERE cm.clinic_id = p_clinic_id
    AND cm.user_id = v_user
    AND cm.status = 'ACTIVE'::public.member_status;

  IF NOT FOUND OR v_role NOT IN ('OWNER'::public.member_role, 'STAFF'::public.member_role, 'DOCTOR'::public.member_role) THEN
    RAISE EXCEPTION 'Access is unavailable for this clinic.' USING ERRCODE = '42501';
  END IF;

  -- 4. Initial read of appointment without row lock to derive lock key and validate
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id AND clinic_id = p_clinic_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appointment not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_appointment.status = 'COMPLETED'::public.appointment_status THEN
    RAISE EXCEPTION 'Cannot cancel an appointment that is already completed.' USING ERRCODE = '22023';
  END IF;

  IF v_appointment.status = 'IN_PROGRESS'::public.appointment_status THEN
    RAISE EXCEPTION 'Cannot cancel an appointment that is currently in consultation.' USING ERRCODE = '22023';
  END IF;

  -- Doctor role authorization: Doctors may only cancel their own appointments
  IF v_role = 'DOCTOR'::public.member_role THEN
    SELECT dp.id INTO v_caller_doctor_id
    FROM public.doctor_profiles dp
    WHERE dp.clinic_id = p_clinic_id AND dp.user_id = v_user AND dp.status = 'ACTIVE';

    IF NOT FOUND OR v_appointment.doctor_profile_id IS DISTINCT FROM v_caller_doctor_id THEN
      RAISE EXCEPTION 'Unauthorized: Doctor can only cancel appointments assigned to their own profile.' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Idempotency: if already CANCELLED, return immediately
  IF v_appointment.status = 'CANCELLED'::public.appointment_status THEN
    RETURN to_jsonb(v_appointment);
  END IF;

  -- 5. Read linked queue entry to derive advisory lock key
  SELECT qe.doctor_profile_id, qe.queue_date
  INTO v_queue_doctor_id, v_queue_date
  FROM public.queue_entries qe
  WHERE qe.clinic_id = p_clinic_id
    AND qe.appointment_id = p_appointment_id
    AND qe.status IN ('WAITING'::public.queue_status, 'CALLED'::public.queue_status)
  LIMIT 1;

  v_queue_doctor_id := COALESCE(v_queue_doctor_id, v_appointment.doctor_profile_id);
  v_queue_date := COALESCE(v_queue_date, CURRENT_DATE);

  -- 6. Hierarchy Step 1: Shared Advisory Lock FIRST
  IF v_queue_doctor_id IS NOT NULL AND v_queue_date IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtext(p_clinic_id::text),
      hashtext(v_queue_doctor_id::text || ':' || v_queue_date::text)
    );
  END IF;

  -- 7. Hierarchy Step 2: Lock & Cancel applicable queue entries FOR UPDATE
  FOR v_queue IN
    SELECT * FROM public.queue_entries
    WHERE clinic_id = p_clinic_id
      AND appointment_id = p_appointment_id
      AND status IN ('WAITING'::public.queue_status, 'CALLED'::public.queue_status)
    FOR UPDATE
  LOOP
    IF (v_queue.doctor_profile_id IS DISTINCT FROM v_queue_doctor_id OR v_queue.queue_date IS DISTINCT FROM v_queue_date) THEN
      RAISE EXCEPTION 'Concurrent modification detected on queue entry assignment. Please retry.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.queue_entries
    SET status = 'CANCELLED'::public.queue_status
    WHERE id = v_queue.id;

    INSERT INTO public.audit_logs (
      clinic_id, user_id, action, entity_type, entity_id, metadata
    ) VALUES (
      p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
      jsonb_build_object(
        'old_status', v_queue.status,
        'new_status', 'CANCELLED',
        'doctor_profile_id', v_queue.doctor_profile_id
      )
    );
  END LOOP;

  -- 8. Hierarchy Step 3: Lock & Update Appointment row FOR UPDATE
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id AND clinic_id = p_clinic_id
  FOR UPDATE;

  v_notes := v_appointment.notes;
  IF p_reason IS NOT NULL AND btrim(p_reason) <> '' THEN
    IF v_notes IS NOT NULL AND btrim(v_notes) <> '' THEN
      v_notes := v_notes || E'\n' || 'Cancellation reason: ' || btrim(p_reason);
    ELSE
      v_notes := 'Cancellation reason: ' || btrim(p_reason);
    END IF;
  END IF;

  UPDATE public.appointments
  SET status = 'CANCELLED'::public.appointment_status,
      notes = v_notes,
      updated_at = clock_timestamp()
  WHERE id = v_appointment.id
  RETURNING * INTO v_appointment;

  -- 9. Audit Log for appointment cancellation
  INSERT INTO public.audit_logs (
    clinic_id, user_id, action, entity_type, entity_id, metadata
  ) VALUES (
    p_clinic_id, v_user, 'APPOINTMENT_CANCELLED', 'appointments', v_appointment.id,
    jsonb_build_object('reason', btrim(COALESCE(p_reason, '')))
  );

  RETURN to_jsonb(v_appointment);
END;
$fn$;

REVOKE ALL ON FUNCTION public.cancel_appointment_atomic(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cancel_appointment_atomic(uuid, uuid, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.cancel_appointment_atomic(uuid, uuid, text) TO authenticated;

-- ============================================================================
-- 7. Atomic Reschedule Appointment RPC (Atomic Schedule Update + Queue Release)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.reschedule_appointment_atomic(
  p_clinic_id uuid,
  p_appointment_id uuid,
  p_new_start timestamptz,
  p_new_end timestamptz,
  p_resulting_status public.appointment_status DEFAULT 'CONFIRMED'::public.appointment_status,
  p_updated_notes text DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_role public.member_role;
  v_caller_doctor_id uuid;
  v_appointment public.appointments%ROWTYPE;
  v_queue public.queue_entries%ROWTYPE;
  v_queue_doctor_id uuid;
  v_queue_date date;
  v_old_start timestamptz;
  v_old_end timestamptz;
BEGIN
  -- 1. Caller Authentication
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = v_user AND status = 'ACTIVE' AND platform_role = 'USER'
  ) THEN
    RAISE EXCEPTION 'Active user profile required.' USING ERRCODE = '42501';
  END IF;

  -- 2. Clinic Operational Status Check
  IF NOT public.clinic_is_operational(p_clinic_id) THEN
    RAISE EXCEPTION 'Clinic is not currently operational.' USING ERRCODE = '42501';
  END IF;

  -- 3. Membership & Role Verification (OWNER, STAFF, or DOCTOR)
  SELECT cm.role INTO v_role
  FROM public.clinic_members cm
  WHERE cm.clinic_id = p_clinic_id
    AND cm.user_id = v_user
    AND cm.status = 'ACTIVE'::public.member_status;

  IF NOT FOUND OR v_role NOT IN ('OWNER'::public.member_role, 'STAFF'::public.member_role, 'DOCTOR'::public.member_role) THEN
    RAISE EXCEPTION 'Access is unavailable for this clinic.' USING ERRCODE = '42501';
  END IF;

  -- 4. Initial read of appointment without row lock to derive lock key and validate
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id AND clinic_id = p_clinic_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appointment not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_appointment.status IN ('COMPLETED'::public.appointment_status, 'CANCELLED'::public.appointment_status) THEN
    RAISE EXCEPTION 'Cannot reschedule an appointment that is already %.', lower(v_appointment.status::text) USING ERRCODE = '22023';
  END IF;

  IF v_appointment.status = 'IN_PROGRESS'::public.appointment_status THEN
    RAISE EXCEPTION 'Cannot reschedule an appointment that is currently in consultation.' USING ERRCODE = '22023';
  END IF;

  -- Doctor role authorization: Doctors may only reschedule their own appointments
  IF v_role = 'DOCTOR'::public.member_role THEN
    SELECT dp.id INTO v_caller_doctor_id
    FROM public.doctor_profiles dp
    WHERE dp.clinic_id = p_clinic_id AND dp.user_id = v_user AND dp.status = 'ACTIVE';

    IF NOT FOUND OR v_appointment.doctor_profile_id IS DISTINCT FROM v_caller_doctor_id THEN
      RAISE EXCEPTION 'Unauthorized: Doctor can only reschedule appointments assigned to their own profile.' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- 5. Read linked queue entry to derive advisory lock key
  SELECT qe.doctor_profile_id, qe.queue_date
  INTO v_queue_doctor_id, v_queue_date
  FROM public.queue_entries qe
  WHERE qe.clinic_id = p_clinic_id
    AND qe.appointment_id = p_appointment_id
    AND qe.status IN ('WAITING'::public.queue_status, 'CALLED'::public.queue_status)
  LIMIT 1;

  v_queue_doctor_id := COALESCE(v_queue_doctor_id, v_appointment.doctor_profile_id);
  v_queue_date := COALESCE(v_queue_date, CURRENT_DATE);

  -- 6. Hierarchy Step 1: Shared Advisory Lock FIRST
  IF v_queue_doctor_id IS NOT NULL AND v_queue_date IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtext(p_clinic_id::text),
      hashtext(v_queue_doctor_id::text || ':' || v_queue_date::text)
    );
  END IF;

  -- 7. Hierarchy Step 2: Lock & Cancel applicable queue entries FOR UPDATE
  FOR v_queue IN
    SELECT * FROM public.queue_entries
    WHERE clinic_id = p_clinic_id
      AND appointment_id = p_appointment_id
      AND status IN ('WAITING'::public.queue_status, 'CALLED'::public.queue_status)
    FOR UPDATE
  LOOP
    IF (v_queue.doctor_profile_id IS DISTINCT FROM v_queue_doctor_id OR v_queue.queue_date IS DISTINCT FROM v_queue_date) THEN
      RAISE EXCEPTION 'Concurrent modification detected on queue entry assignment. Please retry.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.queue_entries
    SET status = 'CANCELLED'::public.queue_status
    WHERE id = v_queue.id;

    INSERT INTO public.audit_logs (
      clinic_id, user_id, action, entity_type, entity_id, metadata
    ) VALUES (
      p_clinic_id, v_user, 'QUEUE_STATUS_TRANSITION', 'queue_entries', v_queue.id,
      jsonb_build_object(
        'old_status', v_queue.status,
        'new_status', 'CANCELLED',
        'doctor_profile_id', v_queue.doctor_profile_id
      )
    );
  END LOOP;

  -- 8. Hierarchy Step 3: Lock & Update Appointment row FOR UPDATE
  SELECT * INTO v_appointment
  FROM public.appointments
  WHERE id = p_appointment_id AND clinic_id = p_clinic_id
  FOR UPDATE;

  v_old_start := v_appointment.scheduled_start;
  v_old_end := v_appointment.scheduled_end;

  UPDATE public.appointments
  SET scheduled_start = p_new_start,
      scheduled_end = p_new_end,
      status = p_resulting_status,
      notes = COALESCE(p_updated_notes, notes),
      updated_at = clock_timestamp()
  WHERE id = v_appointment.id
  RETURNING * INTO v_appointment;

  -- 9. Audit Log for appointment rescheduling
  INSERT INTO public.audit_logs (
    clinic_id, user_id, action, entity_type, entity_id, metadata
  ) VALUES (
    p_clinic_id, v_user, 'APPOINTMENT_RESCHEDULED', 'appointments', v_appointment.id,
    jsonb_build_object(
      'old_start', v_old_start,
      'old_end', v_old_end,
      'new_start', p_new_start,
      'new_end', p_new_end,
      'reason', btrim(COALESCE(p_reason, ''))
    )
  );

  RETURN to_jsonb(v_appointment);
END;
$fn$;

REVOKE ALL ON FUNCTION public.reschedule_appointment_atomic(uuid, uuid, timestamptz, timestamptz, public.appointment_status, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reschedule_appointment_atomic(uuid, uuid, timestamptz, timestamptz, public.appointment_status, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.reschedule_appointment_atomic(uuid, uuid, timestamptz, timestamptz, public.appointment_status, text, text) TO authenticated;

