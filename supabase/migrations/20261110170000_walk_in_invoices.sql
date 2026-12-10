-- Migration: 20261110170000_walk_in_invoices.sql
-- Description: Enable direct billing for walk-in customers and OTC medicine sales by making patient_id nullable,
-- adding customer metadata, and updating the cross-clinic relationship trigger to allow patient_id IS NULL.

-- 1. Make patient_id nullable on invoices and payments to allow walk-in sales without patient registration
ALTER TABLE public.invoices
  ALTER COLUMN patient_id DROP NOT NULL;

ALTER TABLE public.payments
  ALTER COLUMN patient_id DROP NOT NULL;

-- 2. Add customer metadata columns to invoices for walk-in sales
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS customer_type text NOT NULL DEFAULT 'PATIENT',
  ADD COLUMN IF NOT EXISTS customer_name text,
  ADD COLUMN IF NOT EXISTS customer_phone text;

-- 3. Ensure customer_type is either 'PATIENT' or 'WALK_IN'
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'invoices_customer_type_check'
  ) THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT invoices_customer_type_check
      CHECK (customer_type IN ('PATIENT', 'WALK_IN'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'invoices_patient_or_walk_in_check'
  ) THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT invoices_patient_or_walk_in_check
      CHECK (customer_type = 'WALK_IN' OR patient_id IS NOT NULL);
  END IF;
END $$;

COMMENT ON COLUMN public.invoices.customer_type IS 'Indicates whether the invoice is for a registered clinic PATIENT or an unregistered WALK_IN customer.';
COMMENT ON COLUMN public.invoices.customer_name IS 'Optional customer name for walk-in / OTC sales. Displays "Walk-in Customer" when omitted.';
COMMENT ON COLUMN public.invoices.customer_phone IS 'Optional contact phone number for walk-in / OTC sales.';

-- 4. Update validate_clinic_relationships() trigger to allow patient_id IS NULL for walk-in invoices and payments
CREATE OR REPLACE FUNCTION private.validate_clinic_relationships()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'appointments' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Appointment patient must belong to the same clinic';
    END IF;

    -- A newly booked appointment may not have a doctor assigned yet.
    IF NEW.doctor_profile_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.doctor_profiles d
      WHERE d.id = NEW.doctor_profile_id
        AND d.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Appointment doctor must belong to the same clinic';
    END IF;

  ELSIF TG_TABLE_NAME = 'queue_entries' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Queue entry patient must belong to the same clinic';
    END IF;

    IF NEW.doctor_profile_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.doctor_profiles d
      WHERE d.id = NEW.doctor_profile_id AND d.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Queue entry doctor must belong to the same clinic';
    END IF;

    -- queue_entries.appointment_id and doctor_profile_id are nullable in the schema.
    IF NEW.appointment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.appointments a
      WHERE a.id = NEW.appointment_id
        AND a.clinic_id = NEW.clinic_id
        AND a.patient_id = NEW.patient_id
        AND (
          NEW.doctor_profile_id IS NULL
          OR a.doctor_profile_id = NEW.doctor_profile_id
        )
    ) THEN
      RAISE EXCEPTION 'Queue entry appointment must match its patient, clinic and assigned doctor';
    END IF;

  ELSIF TG_TABLE_NAME = 'consultations' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) OR NOT EXISTS (
      SELECT 1 FROM public.doctor_profiles d
      WHERE d.id = NEW.doctor_profile_id AND d.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Consultation patient and doctor must belong to the same clinic';
    END IF;

    -- A consultation can be created without an appointment.
    IF NEW.appointment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.appointments a
      WHERE a.id = NEW.appointment_id
        AND a.clinic_id = NEW.clinic_id
        AND a.patient_id = NEW.patient_id
        AND a.doctor_profile_id = NEW.doctor_profile_id
    ) THEN
      RAISE EXCEPTION 'Consultation appointment must match its patient, doctor and clinic';
    END IF;

  ELSIF TG_TABLE_NAME = 'vitals' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Vitals patient must belong to the same clinic';
    END IF;

    IF NEW.appointment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.appointments a
      WHERE a.id = NEW.appointment_id
        AND a.clinic_id = NEW.clinic_id
        AND a.patient_id = NEW.patient_id
    ) THEN
      RAISE EXCEPTION 'Vitals appointment must match the patient and clinic';
    END IF;

    IF NEW.consultation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.consultations c
      WHERE c.id = NEW.consultation_id
        AND c.clinic_id = NEW.clinic_id
        AND c.patient_id = NEW.patient_id
    ) THEN
      RAISE EXCEPTION 'Vitals consultation must match the patient and clinic';
    END IF;

  ELSIF TG_TABLE_NAME = 'prescriptions' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) OR NOT EXISTS (
      SELECT 1 FROM public.doctor_profiles d
      WHERE d.id = NEW.doctor_profile_id AND d.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Prescription patient and doctor must belong to the same clinic';
    END IF;

    IF NEW.consultation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.consultations c
      WHERE c.id = NEW.consultation_id
        AND c.clinic_id = NEW.clinic_id
        AND c.patient_id = NEW.patient_id
        AND c.doctor_profile_id = NEW.doctor_profile_id
    ) THEN
      RAISE EXCEPTION 'Prescription consultation must match its patient, doctor and clinic';
    END IF;

  ELSIF TG_TABLE_NAME = 'invoices' THEN
    -- Walk-in invoices (customer_type = 'WALK_IN') have patient_id IS NULL; skip the
    -- patient ownership check for them. For registered patients the check still runs.
    IF NEW.patient_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Invoice patient must belong to the same clinic';
    END IF;

    IF NEW.appointment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.appointments a
      WHERE a.id = NEW.appointment_id
        AND a.clinic_id = NEW.clinic_id
        AND a.patient_id = NEW.patient_id
    ) THEN
      RAISE EXCEPTION 'Invoice appointment must match its patient and clinic';
    END IF;

  ELSIF TG_TABLE_NAME = 'payments' THEN
    -- Walk-in payments inherit patient_id = NULL from the linked walk-in invoice;
    -- skip the patient ownership check when patient_id is NULL.
    IF NEW.patient_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.patients p
      WHERE p.id = NEW.patient_id AND p.clinic_id = NEW.clinic_id
    ) THEN
      RAISE EXCEPTION 'Payment patient must belong to the same clinic';
    END IF;

    -- Use IS NOT DISTINCT FROM so that (NULL IS NOT DISTINCT FROM NULL) = TRUE,
    -- allowing walk-in payments where both sides have patient_id = NULL.
    IF NEW.invoice_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = NEW.invoice_id
        AND i.clinic_id = NEW.clinic_id
        AND i.patient_id IS NOT DISTINCT FROM NEW.patient_id
    ) THEN
      RAISE EXCEPTION 'Payment invoice must match its patient and clinic';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
