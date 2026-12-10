import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  type ConsultationRow,
  type PrescriptionRow,
  type PrescriptionItemRow,
  type VitalsRow,
  type InvoiceRow,
  type InvoiceItemRow,
  type PaymentRow,
  type VitalsInput,
  type VitalsWithAliases,
  type MedicationItem,
  type SaveConsultationInput,
  type AppointmentClinicalContext,
  type PrescriptionWithDetails,
  type InvoiceWithDetails,
  type PatientPaymentWithDetails,
  type PatientAppointmentWithDetails,
  type PatientProfileSummary,
  type PatientMedicalHistoryEncounter,
  type PatientMedicalHistoryRecord,
  type RecordPaymentInput,
  type UpdateInvoiceBillingInput,
  type CreateDirectInvoiceInput,
  vitalsInputSchema,
  saveConsultationSchema,
  recordPaymentSchema,
  updateInvoiceBillingSchema,
  createDirectInvoiceSchema,
  calculateLineItem,
  calculateInvoiceTotals,
} from "./clinical";
import {
  assertClinicMemberWithRoles,
  getCallerDoctorProfile,
  readDoctorNameMap,
  transitionQueueEntry,
} from "./appointments.server";
import { getClinicLocalDate } from "./appointments";

type Client = SupabaseClient<Database>;

// -------------------------------------------------------------
// 1. Patient Check-in: Initialize or retrieve e-Prescription & Consultation
// -------------------------------------------------------------

/**
 * Ensures exactly ONE consultation and ONE e-prescription record exist for the appointment.
 * Prevents duplicate e-Prescriptions across multiple check-in clicks or page reloads.
 */
export async function getOrCreatePrescriptionForAppointment(
  db: Client,
  userId: string,
  clinicId: string,
  appointmentId: string
): Promise<{ consultation: ConsultationRow; prescription: PrescriptionRow }> {
  const member = await assertClinicMemberWithRoles(db, userId, clinicId, [
    "OWNER",
    "DOCTOR",
  ]);

  // Fetch appointment to verify clinic isolation, patient, and doctor
  const { data: appt, error: apptError } = await db
    .from("appointments")
    .select("id, clinic_id, patient_id, doctor_profile_id, scheduled_start, status")
    .eq("clinic_id", clinicId)
    .eq("id", appointmentId)
    .single();

  if (apptError || !appt) {
    throw new Error("Appointment not found for e-prescription initialization.");
  }

  if (!appt.doctor_profile_id) {
    throw new Error("Appointment has no assigned doctor.");
  }
  const doctorProfileId: string = appt.doctor_profile_id;

  // SEC-03: Doctor can only initialize prescriptions for their own assigned appointments
  if (member.role === "DOCTOR") {
    const callerDoctor = await getCallerDoctorProfile(db, userId, clinicId);
    if (!callerDoctor || doctorProfileId !== callerDoctor.id) {
      throw new Error("Unauthorized: Doctor can only initialize prescriptions for their own assigned appointments.");
    }
  }

  // 1. Check if consultation record already exists for this appointment
  let consultation: ConsultationRow | null = null;
  const { data: existingConsultation } = await db
    .from("consultations")
    .select("*")
    .eq("clinic_id", clinicId)
    .eq("appointment_id", appointmentId)
    .maybeSingle();

  if (existingConsultation) {
    consultation = existingConsultation;
  } else {
    // Create one draft consultation
    let createdConsult: ConsultationRow | null = null;
    let createConsultError: { message?: string; code?: string } | null = null;
    try {
      const res = await db
        .from("consultations")
        .insert({
          clinic_id: clinicId,
          patient_id: appt.patient_id,
          doctor_profile_id: doctorProfileId,
          appointment_id: appointmentId,
          status: "DRAFT",
        })
        .select("*")
        .single();
      createdConsult = res.data;
      createConsultError = res.error;
    } catch (errRaw: unknown) {
      const err = errRaw as { message?: string; code?: string };
      createConsultError = err as { message?: string; code?: string };
    }

    // SEC-04 Concurrency handling: If creation failed (race condition), re-query to check if concurrent check-in created it
    if (!createdConsult) {
      const { data: rechecked } = await db
        .from("consultations")
        .select("*")
        .eq("clinic_id", clinicId)
        .eq("appointment_id", appointmentId)
        .maybeSingle();
      if (rechecked) {
        createdConsult = rechecked;
        createConsultError = null;
      }
    }

    if (createConsultError || !createdConsult) {
      console.error("[getOrCreatePrescription] Consultation creation failed:", createConsultError);
      throw new Error("Could not initialize consultation record.");
    }
    consultation = createdConsult;
  }

  // 2. Check if e-prescription already exists for this consultation / appointment
  let prescription: PrescriptionRow | null = null;
  const { data: existingRx } = await db
    .from("prescriptions")
    .select("*")
    .eq("clinic_id", clinicId)
    .eq("consultation_id", consultation.id)
    .maybeSingle();

  if (existingRx) {
    prescription = existingRx;
  } else {
    const rxDate = getClinicLocalDate(new Date(appt.scheduled_start));

    let createdRx: PrescriptionRow | null = null;
    let createRxError: { message?: string; code?: string } | null = null;
    try {
      const res = await db
        .from("prescriptions")
        .insert({
          clinic_id: clinicId,
          patient_id: appt.patient_id,
          doctor_profile_id: doctorProfileId,
          consultation_id: consultation.id,
          prescription_date: rxDate,
          status: "ACTIVE",
        })
        .select("*")
        .single();
      createdRx = res.data;
      createRxError = res.error;
    } catch (errRaw: unknown) {
      const err = errRaw as { message?: string; code?: string };
      createRxError = err as { message?: string; code?: string };
    }

    // SEC-04 Concurrency handling: If creation failed, re-query to check if concurrent check-in created it
    if (!createdRx) {
      const { data: recheckedRx } = await db
        .from("prescriptions")
        .select("*")
        .eq("clinic_id", clinicId)
        .eq("consultation_id", consultation.id)
        .maybeSingle();
      if (recheckedRx) {
        createdRx = recheckedRx;
        createRxError = null;
      }
    }

    if (createRxError || !createdRx) {
      console.error("[getOrCreatePrescription] Prescription creation failed:", createRxError);
      throw new Error("Could not initialize e-prescription record.");
    }
    prescription = createdRx;
  }

  return { consultation, prescription };
}

// -------------------------------------------------------------
// 2. Receptionist Vitals Entry & Submission
// -------------------------------------------------------------

/**
 * Saves triage vitals entered by receptionist or clinic owner.
 * Explicitly prevents receptionists from modifying doctor-only clinical fields
 * (diagnosis, notes, or prescriptions).
 */
export async function recordAppointmentVitals(
  db: Client,
  userId: string,
  clinicId: string,
  appointmentId: string,
  rawVitals: unknown
): Promise<VitalsRow> {
  // Only Clinic Owner or Receptionist/Staff can record vitals through this pathway
  await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "STAFF"]);
  const parsed = vitalsInputSchema.parse(rawVitals);

  const { data: appt, error: apptError } = await db
    .from("appointments")
    .select("id, clinic_id, patient_id, status")
    .eq("clinic_id", clinicId)
    .eq("id", appointmentId)
    .single();

  if (apptError || !appt) {
    throw new Error("Appointment not found for recording vitals.");
  }

  // SEC-02: Vitals cannot be modified after appointment is completed
  if (appt.status === "COMPLETED") {
    throw new Error("Cannot record or edit vitals for a completed appointment.");
  }

  // Check if consultation record already exists for this appointment
  const { data: existingConsultation } = await db
    .from("consultations")
    .select("id, status")
    .eq("clinic_id", clinicId)
    .eq("appointment_id", appointmentId)
    .maybeSingle();

  // SEC-02: Vitals cannot be modified after consultation is completed
  if (existingConsultation && existingConsultation.status === "COMPLETED") {
    throw new Error("Cannot record or edit vitals for a completed consultation.");
  }

  // Check if vitals already recorded for this appointment
  const { data: existingVitals } = await db
    .from("vitals")
    .select("id, consultation_id")
    .eq("clinic_id", clinicId)
    .eq("appointment_id", appointmentId)
    .maybeSingle();

  const nowIso = new Date().toISOString();
  let vitalsRecord: VitalsRow;

  const vitalsFields = {
    blood_pressure_systolic: parsed.blood_pressure_systolic ?? parsed.systolic_bp ?? null,
    blood_pressure_diastolic: parsed.blood_pressure_diastolic ?? parsed.diastolic_bp ?? null,
    heart_rate: parsed.heart_rate ?? null,
    temperature: parsed.temperature ?? null,
    respiratory_rate: parsed.respiratory_rate ?? null,
    oxygen_saturation: parsed.oxygen_saturation ?? null,
    height: parsed.height ?? parsed.height_cm ?? null,
    weight: parsed.weight ?? parsed.weight_kg ?? null,
  };

  const linkedConsultationId = existingConsultation?.id ?? existingVitals?.consultation_id ?? null;

  if (existingVitals) {
    const { data, error } = await db
      .from("vitals")
      .update({
        ...vitalsFields,
        recorded_by: userId,
        recorded_at: nowIso,
        consultation_id: linkedConsultationId,
      })
      .eq("clinic_id", clinicId)
      .eq("id", existingVitals.id)
      .select("*")
      .single();

    if (error || !data) throw new Error("Could not update patient vitals.");
    vitalsRecord = data;
  } else {
    const { data, error } = await db
      .from("vitals")
      .insert({
        clinic_id: clinicId,
        patient_id: appt.patient_id,
        appointment_id: appointmentId,
        consultation_id: linkedConsultationId,
        recorded_by: userId,
        recorded_at: nowIso,
        ...vitalsFields,
      })
      .select("*")
      .single();

    if (error || !data) throw new Error("Could not save patient vitals.");
    vitalsRecord = data;
  }

  // If receptionist entered notes, append to appointment notes without overwriting doctor fields
  if (parsed.notes && parsed.notes.trim()) {
    await db
      .from("appointments")
      .update({ notes: parsed.notes.trim() })
      .eq("clinic_id", clinicId)
      .eq("id", appointmentId);
  }

  await db.from("audit_logs").insert({
    clinic_id: clinicId,
    user_id: userId,
    action: "PATIENT_VITALS_RECORDED",
    entity_type: "vitals",
    entity_id: vitalsRecord.id,
    metadata: {
      appointment_id: appointmentId,
      patient_id: appt.patient_id,
    },
  });

  return vitalsRecord;
}

// -------------------------------------------------------------
// 3. Clinical Context Loader for Doctor Workspace
// -------------------------------------------------------------

/**
 * Loads the complete clinical encounter state for an appointment:
 * - Patient demographics
 * - Doctor information
 * - Receptionist vitals
 * - Existing consultation & e-prescription
 * - Prescribed medications
 */
export async function getAppointmentClinicalContext(
  db: Client,
  userId: string,
  clinicId: string,
  appointmentId: string
): Promise<AppointmentClinicalContext> {
  const member = await assertClinicMemberWithRoles(db, userId, clinicId, [
    "OWNER",
    "DOCTOR",
    "STAFF",
  ]);

  // 1. Fetch appointment and patient first
  const { data: appt, error: apptError } = await db
    .from("appointments")
    .select(`
      *,
      patient:patients(*),
      doctor:doctor_profiles(id, specialization, department, user_id),
      clinic:clinics(id, name, display_name, logo_url, address, city, state, postal_code, phone, email)
    `)
    .eq("clinic_id", clinicId)
    .eq("id", appointmentId)
    .single();

  if (apptError || !appt || !appt.patient || !appt.doctor) {
    throw new Error("Clinical appointment context couldn't load.");
  }

  // SEC-03: Doctor can only access clinical context for their assigned appointments
  if (member.role === "DOCTOR") {
    const callerDoctor = await getCallerDoctorProfile(db, userId, clinicId);
    if (!callerDoctor || appt.doctor_profile_id !== callerDoctor.id) {
      throw new Error("Unauthorized: Doctor can only access clinical context for their own assigned appointments.");
    }
  }

  // 2. Consultation & Prescription handling
  let consultation: ConsultationRow | null = null;
  let prescription: PrescriptionRow | null = null;

  if (member.role === "DOCTOR" || member.role === "OWNER") {
    const init = await getOrCreatePrescriptionForAppointment(
      db,
      userId,
      clinicId,
      appointmentId
    );
    consultation = init.consultation;
    prescription = init.prescription;
  } else {
    // Staff role only reads existing consultation and prescription records
    const { data: existingConsult } = await db
      .from("consultations")
      .select("*")
      .eq("clinic_id", clinicId)
      .eq("appointment_id", appointmentId)
      .maybeSingle();

    if (existingConsult) {
      consultation = existingConsult;
      const { data: existingRx } = await db
        .from("prescriptions")
        .select("*")
        .eq("clinic_id", clinicId)
        .eq("consultation_id", existingConsult.id)
        .maybeSingle();
      prescription = existingRx;
    }
  }

  // 3. Fetch doctor name
  const nameMap = await readDoctorNameMap(db, clinicId);
  const doctorDisplayName = nameMap.get((appt.doctor as { user_id: string }).user_id) ?? "Doctor";

  // 4. Fetch prescription items
  let items: PrescriptionItemRow[] = [];
  if (prescription) {
    const { data: fetchedItems } = await db
      .from("prescription_items")
      .select("*")
      .eq("prescription_id", prescription.id)
      .order("created_at", { ascending: true });
    items = fetchedItems ?? [];
  }

  // 5. Fetch vitals
  const { data: vitals } = await db
    .from("vitals")
    .select("*")
    .eq("clinic_id", clinicId)
    .eq("appointment_id", appointmentId)
    .maybeSingle();

  const formattedVitals: VitalsWithAliases | null = vitals
    ? {
        ...vitals,
        systolic_bp: vitals.blood_pressure_systolic,
        diastolic_bp: vitals.blood_pressure_diastolic,
        height_cm: vitals.height,
        weight_kg: vitals.weight,
        notes: appt.notes ?? null,
      }
    : null;

  // 6. Fetch invoice if generated
  const { data: invoice } = await db
    .from("invoices")
    .select("*")
    .eq("clinic_id", clinicId)
    .eq("appointment_id", appointmentId)
    .maybeSingle();

  return {
    appointment: {
      id: appt.id,
      clinic_id: appt.clinic_id,
      patient_id: appt.patient_id,
      doctor_profile_id: appt.doctor_profile_id ?? "",
      status: appt.status,
      scheduled_start: appt.scheduled_start,
      scheduled_end: appt.scheduled_end,
      reason: appt.reason,
      notes: appt.notes,
    },
    patient: {
      id: appt.patient.id,
      patient_number: appt.patient.patient_number,
      first_name: appt.patient.first_name,
      last_name: appt.patient.last_name,
      date_of_birth: appt.patient.date_of_birth,
      gender: appt.patient.gender,
      phone: appt.patient.phone,
      allergies: (appt.patient as { allergies?: string | null }).allergies ?? null,
      notes: (appt.patient as { notes?: string | null }).notes ?? null,
    },
    doctor: {
      id: (appt.doctor as { id: string }).id,
      specialization: (appt.doctor as { specialization: string }).specialization,
      department: (appt.doctor as { department: string | null }).department,
      display_name: doctorDisplayName,
    },
    consultation,
    prescription,
    medications: items ?? [],
    vitals: formattedVitals,
    invoice: invoice ?? null,
    clinic: (appt as unknown as { clinic?: { id: string; name: string; address?: string | null; city?: string | null; state?: string | null; phone?: string | null; email?: string | null } | null }).clinic ?? null,
  };
}

// -------------------------------------------------------------
// 4. Doctor Starts Consultation
// -------------------------------------------------------------

export async function startDoctorConsultation(
  db: Client,
  userId: string,
  clinicId: string,
  appointmentId: string
): Promise<{ consultation: ConsultationRow; prescription: PrescriptionRow }> {
  const member = await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "DOCTOR"]);

  // SEC-03: Doctor can only start consultations assigned to their own profile
  if (member.role === "DOCTOR") {
    const callerDoctor = await getCallerDoctorProfile(db, userId, clinicId);
    const { data: apptCheck } = await db
      .from("appointments")
      .select("doctor_profile_id")
      .eq("clinic_id", clinicId)
      .eq("id", appointmentId)
      .single();
    if (!callerDoctor || (apptCheck && apptCheck.doctor_profile_id !== callerDoctor.id)) {
      throw new Error("Unauthorized: Doctor can only start consultations assigned to their own profile.");
    }
  }

  const { consultation, prescription } = await getOrCreatePrescriptionForAppointment(
    db,
    userId,
    clinicId,
    appointmentId
  );

  // SEC-02: Consultation cannot be restarted or altered after completion
  if (consultation.status === "COMPLETED") {
    throw new Error("Cannot restart a completed consultation.");
  }

  // Transition consultation to IN_PROGRESS if DRAFT
  let updatedConsult = consultation;
  if (consultation.status === "DRAFT") {
    const { data, error } = await db
      .from("consultations")
      .update({ status: "IN_PROGRESS" })
      .eq("clinic_id", clinicId)
      .eq("id", consultation.id)
      .select("*")
      .single();

    if (!error && data) updatedConsult = data;
  }

  // Update associated active queue entry to IN_CONSULTATION through valid state transitions
  const { data: queueEntry } = await db
    .from("queue_entries")
    .select("id, status")
    .eq("clinic_id", clinicId)
    .eq("appointment_id", appointmentId)
    .in("status", ["WAITING", "CALLED"])
    .maybeSingle();

  if (queueEntry) {
    if (queueEntry.status === "WAITING") {
      await transitionQueueEntry(db, userId, clinicId, queueEntry.id, "CALLED");
    }
    await transitionQueueEntry(db, userId, clinicId, queueEntry.id, "IN_CONSULTATION");
  }

  await db.from("audit_logs").insert({
    clinic_id: clinicId,
    user_id: userId,
    action: "CONSULTATION_STARTED",
    entity_type: "consultations",
    entity_id: consultation.id,
    metadata: { appointment_id: appointmentId },
  });

  return { consultation: updatedConsult, prescription };
}

// -------------------------------------------------------------
// 5. Doctor Saves or Completes Consultation & e-Prescription
// -------------------------------------------------------------

export async function saveOrCompleteDoctorConsultation(
  db: Client,
  userId: string,
  clinicId: string,
  rawInput: unknown
): Promise<{
  consultation: ConsultationRow;
  prescription: PrescriptionRow;
  invoice: InvoiceRow | null;
  nextQueueEntry: { id: string; queue_number: number } | null;
}> {
  const member = await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "DOCTOR"]);
  const input = saveConsultationSchema.parse(rawInput);
  const isFinishing = Boolean(input.finalize || input.isComplete);

  if (isFinishing && (!input.assessment || !input.assessment.trim())) {
    throw new Error("Diagnosis/Assessment is required to complete the consultation.");
  }

  // 1. Try atomic PostgreSQL RPC for finalization
  if (isFinishing && typeof (db as unknown as {
      rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string; code?: string } | null }>;
    }).rpc === "function") {
    try {
      const { data: rpcData, error: rpcError } = await (db as unknown as {
      rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string; code?: string } | null }>;
    }).rpc(
        "complete_doctor_consultation",
        {
          p_clinic_id: clinicId,
          p_appointment_id: input.appointmentId,
          p_chief_complaint: input.chief_complaint || null,
          p_assessment: input.assessment || null,
          p_clinical_notes: input.clinical_notes || null,
          p_follow_up_date: input.follow_up_date || null,
          p_follow_up_notes: input.follow_up_notes || null,
          p_prescription_instructions: input.prescription_instructions || null,
          p_medications: input.medications || [],
        }
      );

      if (!rpcError && rpcData) {
        const rpcObj = rpcData as { consultation?: unknown; prescription?: unknown; invoice?: unknown; nextQueueEntry?: unknown };
        return {
          consultation: (rpcObj.consultation ?? null) as never,
          prescription: (rpcObj.prescription ?? null) as never,
          invoice: (rpcObj.invoice ?? null) as never,
          nextQueueEntry: (rpcObj.nextQueueEntry ?? null) as never,
        };
      }

      // If the function exists and returned a database error (e.g. 42501 unauthorized, 22023 missing diagnosis, immutability, etc.)
      const isMissingRpc =
        rpcError &&
        (rpcError.code === "PGRST202" ||
          rpcError.message?.toLowerCase().includes("could not find the function") ||
          (rpcError.message?.toLowerCase().includes("function") && rpcError.message?.toLowerCase().includes("not found")) ||
          rpcError.message?.toLowerCase().includes("does not exist"));

      if (isMissingRpc) {
        throw new Error(
          "Database consultation completion procedure unavailable. Please ensure database migrations are applied."
        );
      }

      if (rpcError) {
        console.error("[saveOrCompleteDoctorConsultation] RPC error:", rpcError);
        throw new Error(rpcError.message || "Failed to complete consultation.");
      }
    } catch (errRaw: unknown) {
      const err = errRaw as { message?: string; code?: string };
      const isMissingRpc =
        err.code === "PGRST202" ||
        err.message?.toLowerCase().includes("could not find the function") ||
        (err.message?.toLowerCase().includes("function") && err.message?.toLowerCase().includes("not found")) ||
        err.message?.toLowerCase().includes("does not exist");

      if (isMissingRpc) {
        throw new Error(
          "Database consultation completion procedure unavailable. Please ensure database migrations are applied."
        );
      }

      if (err.message) {
        throw err;
      }
    }
  }

  // SEC-03: Doctor can only modify consultations assigned to their own profile
  if (member.role === "DOCTOR") {
    const callerDoctor = await getCallerDoctorProfile(db, userId, clinicId);
    if (!callerDoctor) {
      throw new Error("Active doctor profile not found for this clinic.");
    }
    const { data: apptRow } = await db
      .from("appointments")
      .select("doctor_profile_id")
      .eq("clinic_id", clinicId)
      .eq("id", input.appointmentId)
      .single();
    if (!apptRow || apptRow.doctor_profile_id !== callerDoctor.id) {
      throw new Error("Unauthorized: Doctor can only modify consultations assigned to their own profile.");
    }
  }

  // 2. Direct RLS transaction flow (for Save Draft or environments where RPC is fallback)
  const { consultation, prescription } = await getOrCreatePrescriptionForAppointment(
    db,
    userId,
    clinicId,
    input.appointmentId
  );

  // SEC-02 & Idempotency: Handle completed records safely
  if (isFinishing) {
    if (consultation.status === "COMPLETED" && prescription.status === "COMPLETED") {
      // Repeated completion click: safely retrieve existing invoice and return idempotently
      const { data: existingInv } = await db
        .from("invoices")
        .select("*")
        .eq("clinic_id", clinicId)
        .eq("appointment_id", input.appointmentId)
        .maybeSingle();

      if (!existingInv) {
        throw new Error("Inconsistent record state: Consultation is completed but billing invoice is missing.");
      }

      return {
        consultation,
        prescription,
        invoice: existingInv,
        nextQueueEntry: null,
      };
    }
    if (consultation.status === "COMPLETED" && prescription.status !== "COMPLETED") {
      throw new Error("Inconsistent clinical record state: consultation is completed but prescription is not finalized.");
    }
    if (prescription.status === "COMPLETED" && consultation.status !== "COMPLETED") {
      throw new Error("Inconsistent clinical record state: prescription is finalized but consultation is not completed.");
    }
  } else {
    // Draft / update attempt on completed records is forbidden
    if (consultation.status === "COMPLETED") {
      throw new Error("Cannot modify a completed consultation. Clinical records are finalized upon completion.");
    }
    if (prescription.status === "COMPLETED") {
      throw new Error("Cannot modify a finalized e-prescription.");
    }
  }

  if (member.role === "DOCTOR") {
    const callerDoctor = await getCallerDoctorProfile(db, userId, clinicId);
    if (consultation.doctor_profile_id !== callerDoctor?.id) {
      throw new Error("Unauthorized: Doctor can only modify consultations assigned to their own profile.");
    }
    if (prescription.doctor_profile_id && prescription.doctor_profile_id !== callerDoctor?.id) {
      throw new Error("Unauthorized: Doctor can only modify prescriptions assigned to their own profile.");
    }
  }

  const nowIso = new Date().toISOString();

  // Step A: Sync Prescription Items FIRST while prescription is still ACTIVE/editable!
  const { error: itemsDeleteErr } = await db
    .from("prescription_items")
    .delete()
    .eq("prescription_id", prescription.id);

  if (itemsDeleteErr) {
    console.error("[saveConsultation] Items delete error:", itemsDeleteErr);
    throw new Error("Failed to clear existing prescription items.");
  }

  if (input.medications.length > 0) {
    const itemsToInsert = input.medications.map((m) => {
      let inst = m.instructions || "";
      if (m.meal_timing) {
        inst = inst ? `${m.meal_timing} · ${inst}` : m.meal_timing;
      }
      const medName = (m.medicine_name || m.name || "").trim();
      return {
        prescription_id: prescription.id,
        medicine_name: medName,
        dosage: m.dosage?.trim() || null,
        frequency: m.frequency.trim(),
        duration: m.duration?.trim() || null,
        instructions: inst || null,
      };
    });

    const { error: itemsInsertError } = await db
      .from("prescription_items")
      .insert(itemsToInsert);

    if (itemsInsertError) {
      console.error("[saveConsultation] Items insert error:", itemsInsertError);
      throw new Error("Failed to persist prescription items.");
    }
  }

  // Step B: Finalize prescription ONLY AFTER items are successfully persisted
  const rxUpdatePayload: Database["public"]["Tables"]["prescriptions"]["Update"] = {
    instructions: input.prescription_instructions || null,
  };
  if (isFinishing) {
    rxUpdatePayload.status = "COMPLETED";
  }

  const { data: updatedRx, error: rxUpdateError } = await db
    .from("prescriptions")
    .update(rxUpdatePayload)
    .eq("clinic_id", clinicId)
    .eq("id", prescription.id)
    .select("*")
    .single();

  if (rxUpdateError || !updatedRx) {
    throw new Error("Failed to update e-prescription record.");
  }

  // Step C: Update Consultation fields
  const consultUpdatePayload: Database["public"]["Tables"]["consultations"]["Update"] = {
    chief_complaint: input.chief_complaint || null,
    assessment: input.assessment || null,
    clinical_notes: input.clinical_notes || null,
    follow_up_date: input.follow_up_date || null,
    follow_up_notes: input.follow_up_notes || null,
  };

  if (isFinishing) {
    consultUpdatePayload.status = "COMPLETED";
    consultUpdatePayload.completed_at = nowIso;
  }

  const { data: updatedConsult, error: consultUpdateError } = await db
    .from("consultations")
    .update(consultUpdatePayload)
    .eq("clinic_id", clinicId)
    .eq("id", consultation.id)
    .select("*")
    .single();

  if (consultUpdateError || !updatedConsult) {
    throw new Error("Failed to save consultation details.");
  }

  let generatedInvoice: InvoiceRow | null = null;
  let nextQueueEntry: { id: string; queue_number: number } | null = null;

  // Step D: On Complete Consultation: Finalize queue, appointment & initialize billing
  if (isFinishing) {
    // 1. Update appointment status to COMPLETED
    await db
      .from("appointments")
      .update({ status: "COMPLETED" })
      .eq("clinic_id", clinicId)
      .eq("id", input.appointmentId);

    // 2. Safe queue state-machine transition (only WAITING, CALLED, or IN_CONSULTATION)
    const { data: activeQueue } = await db
      .from("queue_entries")
      .select("*")
      .eq("clinic_id", clinicId)
      .eq("appointment_id", input.appointmentId)
      .maybeSingle();

    if (activeQueue) {
      const eligibleStatuses = ["WAITING", "CALLED", "IN_CONSULTATION"];
      if (eligibleStatuses.includes(activeQueue.status)) {
        if (activeQueue.status === "WAITING") {
          await transitionQueueEntry(db, userId, clinicId, activeQueue.id, "CALLED");
          await transitionQueueEntry(db, userId, clinicId, activeQueue.id, "IN_CONSULTATION");
        } else if (activeQueue.status === "CALLED") {
          await transitionQueueEntry(db, userId, clinicId, activeQueue.id, "IN_CONSULTATION");
        }

        await transitionQueueEntry(db, userId, clinicId, activeQueue.id, "COMPLETED", {
          assessment: input.assessment ?? undefined,
          clinical_notes: input.clinical_notes ?? undefined,
        });

        // Auto-call next waiting patient for this doctor only when successfully transitioned
        if (activeQueue.doctor_profile_id) {
          // Guard: Verify no other patient is currently CALLED or IN_CONSULTATION
          const { data: existingActive } = await db
            .from("queue_entries")
            .select("id, status")
            .eq("clinic_id", clinicId)
            .eq("doctor_profile_id", activeQueue.doctor_profile_id)
            .eq("queue_date", activeQueue.queue_date)
            .in("status", ["CALLED", "IN_CONSULTATION"])
            .neq("id", activeQueue.id)
            .maybeSingle();

          const hasActiveConflict =
            existingActive &&
            existingActive.id !== activeQueue.id &&
            (existingActive.status === "CALLED" || existingActive.status === "IN_CONSULTATION");

          if (!hasActiveConflict) {
            const { data: nextWaiting } = await db
              .from("queue_entries")
              .select("*")
              .eq("clinic_id", clinicId)
              .eq("doctor_profile_id", activeQueue.doctor_profile_id)
              .eq("queue_date", activeQueue.queue_date)
              .eq("status", "WAITING")
              .order("queue_number", { ascending: true })
              .limit(1)
              .maybeSingle();

            if (nextWaiting) {
              const calledEntry = await transitionQueueEntry(
                db,
                userId,
                clinicId,
                nextWaiting.id,
                "CALLED"
              );
              if (calledEntry) {
                nextQueueEntry = { id: calledEntry.id, queue_number: calledEntry.queue_number };
              }
            }
          }
        }
      }
    }

    // 3. Initialize Clinic Billing / Invoice using authenticated client (prevent duplicates)
    const { data: existingInvoice } = await db
      .from("invoices")
      .select("*")
      .eq("clinic_id", clinicId)
      .eq("appointment_id", input.appointmentId)
      .maybeSingle();

    if (existingInvoice) {
      generatedInvoice = existingInvoice;
    } else {
      let consultationFee = 500;
      if (consultation.doctor_profile_id) {
        const { data: docProf } = await db
          .from("doctor_profiles")
          .select("consultation_fee")
          .eq("id", consultation.doctor_profile_id)
          .maybeSingle();
        if (docProf && docProf.consultation_fee != null && Number(docProf.consultation_fee) >= 0) {
          consultationFee = Number(docProf.consultation_fee);
        }
      }

      const invoiceItemsInput: Array<{
        description: string;
        quantity: number;
        unit_price: number;
        discount?: number;
      }> = [
        {
          description: "Doctor Consultation Fee",
          quantity: 1,
          unit_price: consultationFee,
          discount: 0,
        },
      ];

      let hasUnpricedMeds = false;
      for (const med of input.medications) {
        const medName = med.medicine_name || med.name || "Medicine";
        const medExt = med as { quantity?: number | string | null; unit_price?: number | string | null };
        const qty = medExt.quantity != null && Number(medExt.quantity) > 0 ? Number(medExt.quantity) : 1;
        const rawPrice = medExt.unit_price;

        let unitPrice = 0;
        if (rawPrice != null && !Number.isNaN(Number(rawPrice))) {
          unitPrice = Math.max(0, Number(rawPrice));
        } else {
          unitPrice = 0;
          hasUnpricedMeds = true;
        }

        invoiceItemsInput.push({
          description: `Rx: ${medName}${med.dosage ? ` (${med.dosage})` : ""}`,
          quantity: qty,
          unit_price: unitPrice,
          discount: 0,
        });
      }

      const calculatedInvoice = calculateInvoiceTotals({
        items: invoiceItemsInput,
        amountPaid: 0,
      });

      const initialStatus = (hasUnpricedMeds && input.medications.length > 0) ? "DRAFT" : "ISSUED";
      const subtotal = calculatedInvoice.subtotal;
      const discount = 0;
      const totalAmount = calculatedInvoice.totalAmount;

      const invoiceItemsData = calculatedInvoice.items.map((it) => ({
        description: it.description,
        quantity: it.quantity,
        unit_price: it.unit_price,
        total: it.total,
        is_free: Boolean(it.is_free),
      }));

      const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const randPart = crypto.randomUUID().slice(0, 6).toUpperCase();
      const invoiceNumber = `INV-${datePart}-${randPart}`;

      const { data: createdInv, error: invInsertError } = await db
        .from("invoices")
        .insert({
          clinic_id: clinicId,
          patient_id: consultation.patient_id,
          appointment_id: input.appointmentId,
          invoice_number: invoiceNumber,
          status: initialStatus,
          subtotal,
          tax: 0,
          discount,
          total_amount: totalAmount,
          amount_paid: 0,
          amount_due: totalAmount,
          issued_at: initialStatus === "ISSUED" ? nowIso : null,
          created_by: userId,
        })
        .select("*")
        .single();

      if (invInsertError || !createdInv) {
        // Concurrency check: if created by another request, fetch it
        const { data: recheckedInv } = await db
          .from("invoices")
          .select("*")
          .eq("clinic_id", clinicId)
          .eq("appointment_id", input.appointmentId)
          .maybeSingle();

        if (recheckedInv) {
          generatedInvoice = recheckedInv;
        } else {
          console.error("[saveOrCompleteDoctorConsultation] Invoice creation error:", invInsertError);
          throw new Error("Failed to initialize billing invoice for consultation.");
        }
      } else {
        generatedInvoice = createdInv;
        const itemsToInsert = invoiceItemsData.map((item) => ({
          ...item,
          invoice_id: createdInv.id,
        }));
        const { error: itemsErr } = await db.from("invoice_items").insert(itemsToInsert);
        if (itemsErr) {
          console.error("[saveOrCompleteDoctorConsultation] Invoice items error:", itemsErr);
        }
      }
    }

    // 4. Audit Log
    await db.from("audit_logs").insert({
      clinic_id: clinicId,
      user_id: userId,
      action: "CONSULTATION_COMPLETED",
      entity_type: "consultations",
      entity_id: consultation.id,
      metadata: {
        appointment_id: input.appointmentId,
        invoice_id: generatedInvoice?.id,
        prescription_id: prescription.id,
      },
    });
  }

  return {
    consultation: updatedConsult,
    prescription: updatedRx,
    invoice: generatedInvoice,
    nextQueueEntry,
  };
}

// -------------------------------------------------------------
// 6. Doctor Prescriptions List
// -------------------------------------------------------------

export async function listDoctorPrescriptions(
  db: Client,
  userId: string,
  clinicId: string,
  doctorProfileId?: string
): Promise<PrescriptionWithDetails[]> {
  const member = await assertClinicMemberWithRoles(db, userId, clinicId, [
    "OWNER",
    "DOCTOR",
    "STAFF",
  ]);

  let targetDoctorProfileId = doctorProfileId;
  // SEC-03: Doctor can only access prescriptions for their own doctor profile
  if (member.role === "DOCTOR") {
    const callerDoctor = await getCallerDoctorProfile(db, userId, clinicId);
    if (!callerDoctor) return [];
    targetDoctorProfileId = callerDoctor.id;
  }

  let q = db
    .from("prescriptions")
    .select(`
      *,
      clinic:clinics(id, name, display_name, logo_url, address, city, state, postal_code, phone, email),
      patient:patients(id, patient_number, first_name, last_name, date_of_birth, gender, phone),
      doctor:doctor_profiles(id, specialization, department, user_id),
      consultation:consultations(id, status, assessment, clinical_notes, follow_up_date, follow_up_notes)
    `)
    .eq("clinic_id", clinicId)
    .order("prescription_date", { ascending: false });

  if (targetDoctorProfileId) {
    q = q.eq("doctor_profile_id", targetDoctorProfileId);
  }

  const { data: rxRows, error } = await q;
  if (error || !rxRows) return [];

  const rxIds = rxRows.map((r) => r.id);
  const itemMap = new Map<string, PrescriptionItemRow[]>();

  if (rxIds.length > 0) {
    const { data: items } = await db
      .from("prescription_items")
      .select("*")
      .in("prescription_id", rxIds);

    if (items) {
      for (const item of items) {
        const list = itemMap.get(item.prescription_id) ?? [];
        list.push(item);
        itemMap.set(item.prescription_id, list);
      }
    }
  }

  const nameMap = await readDoctorNameMap(db, clinicId);

  return rxRows.map((r) => ({
    ...r,
    items: itemMap.get(r.id) ?? [],
    clinic: r.clinic ?? null,
    consultation: (r.consultation ?? null) as unknown as NonNullable<PrescriptionWithDetails["consultation"]> | null,
    doctor: r.doctor
      ? {
          ...r.doctor,
          display_name: nameMap.get(r.doctor.user_id) ?? "Doctor",
        }
      : null,
  }));
}

// -------------------------------------------------------------
// 7. Patient Prescriptions (Patient Portal)
// -------------------------------------------------------------

export async function listPatientPrescriptions(
  db: Client,
  userId: string,
  clinicId?: string
): Promise<PrescriptionWithDetails[]> {
  // Find patient record linked to caller's user_id
  let patientQuery = db.from("patients").select("id, clinic_id").eq("user_id", userId);
  if (clinicId) patientQuery = patientQuery.eq("clinic_id", clinicId);

  const { data: patients } = await patientQuery;
  const patientIds = (patients ?? []).map((p) => p.id);

  if (patientIds.length === 0) return [];

  const { data: rxRows, error } = await db
    .from("prescriptions")
    .select(`
      *,
      clinic:clinics(id, name, display_name, logo_url, address, city, state, postal_code, phone, email),
      patient:patients(id, patient_number, first_name, last_name, date_of_birth, gender, phone),
      doctor:doctor_profiles(id, specialization, department, user_id),
      consultation:consultations(id, status, assessment, clinical_notes, follow_up_date, follow_up_notes)
    `)
    .in("patient_id", patientIds)
    .eq("status", "COMPLETED") // Patients only access their own finalized prescriptions
    .order("prescription_date", { ascending: false });

  if (error || !rxRows) return [];

  const rxIds = rxRows.map((r) => r.id);
  const itemMap = new Map<string, PrescriptionItemRow[]>();

  if (rxIds.length > 0) {
    const { data: items } = await db
      .from("prescription_items")
      .select("*")
      .in("prescription_id", rxIds);

    for (const item of items ?? []) {
      const list = itemMap.get(item.prescription_id) ?? [];
      list.push(item);
      itemMap.set(item.prescription_id, list);
    }
  }

  // Load clinic name maps
  const clinicIds = Array.from(new Set(rxRows.map((r) => r.clinic_id)));
  const nameMap = new Map<string, string>();
  for (const cId of clinicIds) {
    const map = await readDoctorNameMap(db, cId);
    map.forEach((val: string, key: string) => nameMap.set(key, val));
  }

  return rxRows.map((r) => ({
    ...r,
    items: itemMap.get(r.id) ?? [],
    clinic: r.clinic ?? null,
    consultation: (r.consultation ?? null) as unknown as NonNullable<PrescriptionWithDetails["consultation"]> | null,
    doctor: r.doctor
      ? {
          ...r.doctor,
          display_name: nameMap.get(r.doctor.user_id) ?? "Doctor",
        }
      : null,
  }));
}

// -------------------------------------------------------------
// 8. Clinic Billing & Invoices
// -------------------------------------------------------------

export async function listClinicInvoices(
  db: Client,
  userId: string,
  clinicId: string,
  statusFilter?: string
): Promise<InvoiceWithDetails[]> {
  await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "STAFF"]);

  let q = db
    .from("invoices")
    .select(`
      *,
      patient:patients(id, patient_number, first_name, last_name, phone),
      appointment:appointments(id, scheduled_start, scheduled_end, appointment_type)
    `)
    .eq("clinic_id", clinicId)
    .order("created_at", { ascending: false });

  if (statusFilter && statusFilter !== "ALL") {
    q = q.eq("status", statusFilter as unknown as never);
  }

  const { data: invoices, error } = await q;
  if (error || !invoices) return [];

  const invoiceIds = invoices.map((inv) => inv.id);
  if (invoiceIds.length === 0) return [];

  const [itemsRes, paymentsRes] = await Promise.all([
    db.from("invoice_items").select("*").in("invoice_id", invoiceIds),
    db.from("payments").select("*").in("invoice_id", invoiceIds).order("created_at", { ascending: false }),
  ]);

  const itemsMap = new Map<string, InvoiceItemRow[]>();
  for (const item of itemsRes.data ?? []) {
    const list = itemsMap.get(item.invoice_id) ?? [];
    list.push(item);
    itemsMap.set(item.invoice_id, list);
  }

  const paymentsMap = new Map<string, PaymentRow[]>();
  for (const p of paymentsRes.data ?? []) {
    if (p.invoice_id) {
      const list = paymentsMap.get(p.invoice_id) ?? [];
      list.push(p);
      paymentsMap.set(p.invoice_id, list);
    }
  }

  return invoices.map((inv) => ({
    ...inv,
    items: itemsMap.get(inv.id) ?? [],
    payments: paymentsMap.get(inv.id) ?? [],
  }));
}

export async function recordInvoicePayment(
  db: Client,
  userId: string,
  clinicId: string,
  rawInput: unknown
): Promise<{ invoice: InvoiceRow; payment: PaymentRow }> {
  await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "STAFF"]);
  const input = recordPaymentSchema.parse(rawInput);

  const { data: invCheck } = await db
    .from("invoices")
    .select("status")
    .eq("id", input.invoiceId)
    .eq("clinic_id", clinicId)
    .maybeSingle();

  if (invCheck && invCheck.status === "DRAFT") {
    throw new Error("Cannot record payment for a draft invoice. Please enter medicine prices and finalize the bill first.");
  }

  // SEC-04: Sole atomic payment execution path using PostgreSQL stored procedure.
  // Serialises concurrent payments via FOR UPDATE and provides all-or-nothing rollback.
  // The non-atomic REST fallback is permanently removed to prevent orphan payments or race conditions.
  const { data: rpcRes, error: rpcErr } = await (db.rpc as unknown as (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string; code?: string } | null }>)("record_invoice_payment", {
    p_clinic_id: clinicId,
    p_invoice_id: input.invoiceId,
    p_amount: Number(input.amount),
    p_payment_method: input.payment_method as unknown as never,
    p_reference: input.transaction_reference || null,
  });

  if (rpcErr) {
    console.error("[recordInvoicePayment] RPC execution error:", rpcErr);
    throw new Error(rpcErr.message || "Failed to record payment through atomic transaction.");
  }

  if (!rpcRes) {
    throw new Error("Payment transaction returned empty response.");
  }

  const parsed = rpcRes as unknown as { invoice: InvoiceRow; payment: PaymentRow };
  return { invoice: parsed.invoice, payment: parsed.payment };
}

// Per-isolate serialization guard for multi-step draft invoice updates.
// Note: Across Cloudflare Worker isolates, authoritative concurrency control lives in
// PostgreSQL row locking (e.g., record_invoice_payment FOR UPDATE).
const invoiceMutationLocks = new Map<string, Promise<void>>();

async function withInvoiceLock<T>(invoiceId: string, fn: () => Promise<T>): Promise<T> {
  while (invoiceMutationLocks.has(invoiceId)) {
    await invoiceMutationLocks.get(invoiceId);
  }
  let resolveLock!: () => void;
  const lockPromise = new Promise<void>((res) => {
    resolveLock = res;
  });
  invoiceMutationLocks.set(invoiceId, lockPromise);
  try {
    return await fn();
  } finally {
    invoiceMutationLocks.delete(invoiceId);
    resolveLock();
  }
}

export async function updateInvoiceBilling(
  db: Client,
  userId: string,
  clinicId: string,
  rawInput: unknown
): Promise<InvoiceWithDetails> {
  await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "STAFF"]);
  const input = updateInvoiceBillingSchema.parse(rawInput);

  return withInvoiceLock(input.invoiceId, async () => {
    // 1. Fetch invoice with verification
    const { data: inv, error: invErr } = await db
      .from("invoices")
      .select("*, patient:patients(id, patient_number, first_name, last_name, phone), appointment:appointments(id, scheduled_start, scheduled_end, appointment_type)")
      .eq("id", input.invoiceId)
      .eq("clinic_id", clinicId)
      .single();

    if (invErr || !inv) {
      throw new Error("Invoice not found or access denied.");
    }

    // Historical invoice integrity: paid or cancelled invoices cannot be edited
    if (inv.status === "PAID") {
      throw new Error("Cannot modify a paid invoice. Historical invoice prices and totals are preserved.");
    }
    if (inv.status === "CANCELLED") {
      throw new Error("Cannot modify a cancelled invoice.");
    }

    // 2. Server-side Idempotency:
    // If the invoice is already finalized (ISSUED) and finalization is requested again,
    // repeating the operation must never append items, recreate price-less items, or alter totals.
    // Return the existing authoritative invoice and persisted items.
    if (inv.status === "ISSUED" && input.finalize) {
      const [existingItemsRes, existingPaymentsRes] = await Promise.all([
        db.from("invoice_items").select("*").eq("invoice_id", input.invoiceId).order("created_at", { ascending: true }),
        db.from("payments").select("*").eq("invoice_id", input.invoiceId).order("created_at", { ascending: false }),
      ]);

      return {
        ...inv,
        items: existingItemsRes.data ?? [],
        payments: existingPaymentsRes.data ?? [],
      };
    }

    // 3. Validate line items
    for (const it of input.items) {
      if (Number(it.unit_price) < 0) {
        throw new Error(`Unit price for '${it.description}' cannot be negative.`);
      }
      if (Number(it.quantity) <= 0) {
        throw new Error(`Quantity for '${it.description}' must be greater than 0.`);
      }
    }

    const calculated = calculateInvoiceTotals({
      items: input.items,
      discountType: input.discountType,
      discountValue: input.discountValue,
      amountPaid: inv.amount_paid,
    });

    if (input.finalize) {
      for (const it of calculated.items) {
        if (it.is_missing_price) {
          throw new Error(
            `Item '${it.description}' has a missing or zero price. A valid positive price is required before finalizing the invoice.`
          );
        }
      }
    }

    let newStatus: Database["public"]["Enums"]["invoice_status"] = inv.status;
    if (inv.amount_paid >= calculated.totalAmount && calculated.totalAmount > 0) {
      newStatus = "PAID";
    } else if (inv.amount_paid > 0) {
      newStatus = "PARTIALLY_PAID";
    } else if (input.finalize) {
      newStatus = "ISSUED";
    } else {
      newStatus = "DRAFT";
    }

    const nowIso = new Date().toISOString();

    const updateRes = await db
      .from("invoices")
      .update({
        subtotal: calculated.subtotal,
        discount: calculated.totalDiscount,
        total_amount: calculated.totalAmount,
        amount_due: calculated.amountDue,
        status: newStatus,
        issued_at: (newStatus === "ISSUED" && !inv.issued_at) ? nowIso : inv.issued_at,
        updated_at: nowIso,
      })
      .eq("id", input.invoiceId)
      .eq("clinic_id", clinicId)
      .select("*")
      .single();

    if (updateRes.error || !updateRes.data) {
      throw new Error(updateRes.error?.message || "Failed to update invoice.");
    }
    const updatedInv = updateRes.data;

    // 4. Item Replacement using strictly caller RLS permissions (OWNER/STAFF granted DELETE/INSERT RLS).
    const delRes = await db.from("invoice_items").delete().eq("invoice_id", input.invoiceId);
    if (delRes?.error) {
      throw new Error(delRes.error.message || "Failed to replace existing invoice items.");
    }

    const itemsToInsert = calculated.items.map((it) => ({
      invoice_id: input.invoiceId,
      description: it.description,
      quantity: it.quantity,
      unit_price: it.unit_price,
      total: it.total,
      is_free: Boolean(it.is_free),
    }));

    let { error: itemsErr } = await db.from("invoice_items").insert(itemsToInsert);
    if (itemsErr && (itemsErr.code === "42703" || itemsErr.message?.includes("is_free"))) {
      const fallbackItems = itemsToInsert.map(({ is_free: _ignored, ...rest }) => rest);
      const retryRes = await db.from("invoice_items").insert(fallbackItems as unknown as never);
      itemsErr = retryRes.error;
    }
    if (itemsErr) {
      throw new Error(itemsErr.message || "Failed to save invoice line items.");
    }

    await db.from("audit_logs").insert({
      clinic_id: clinicId,
      user_id: userId,
      action: "INVOICE_UPDATED",
      entity_type: "invoices",
      entity_id: input.invoiceId,
      metadata: {
        subtotal: calculated.subtotal,
        discount: calculated.totalDiscount,
        total_amount: calculated.totalAmount,
        amount_due: calculated.amountDue,
        status: newStatus,
        finalized: input.finalize,
        items_count: itemsToInsert.length,
      },
    });

    const { data: payments = [] } = await db
      .from("payments")
      .select("*")
      .eq("invoice_id", input.invoiceId)
      .order("created_at", { ascending: false });

    const { data: refreshedItems = [] } = await db
      .from("invoice_items")
      .select("*")
      .eq("invoice_id", input.invoiceId)
      .order("created_at", { ascending: true });

    return {
      ...updatedInv!,
      patient: inv.patient,
      appointment: inv.appointment,
      items: refreshedItems ?? [],
      payments: payments ?? [],
    };
  });
}

export async function createDirectInvoice(
  db: Client,
  userId: string,
  clinicId: string,
  rawInput: unknown
): Promise<InvoiceWithDetails> {
  await assertClinicMemberWithRoles(db, userId, clinicId, ["OWNER", "STAFF"]);
  const input = createDirectInvoiceSchema.parse(rawInput);

  let patient: {
    id: string;
    patient_number: string;
    first_name: string;
    last_name: string | null;
    phone: string | null;
  } | null = null;

  const isWalkIn = input.customerType === "WALK_IN";

  if (isWalkIn) {
    patient = null;
  } else {
    if (!input.patientId) {
      throw new Error("Patient not found in this clinic.");
    }
    const { data: p, error: patientErr } = await db
      .from("patients")
      .select("id, patient_number, first_name, last_name, phone")
      .eq("id", input.patientId)
      .eq("clinic_id", clinicId)
      .single();

    if (patientErr || !p) {
      throw new Error("Patient not found in this clinic.");
    }
    patient = p;
  }

  for (const it of input.items) {
    if (Number(it.unit_price) < 0) {
      throw new Error(`Unit price for '${it.description}' cannot be negative.`);
    }
    if (Number(it.quantity) <= 0) {
      throw new Error(`Quantity for '${it.description}' must be greater than 0.`);
    }
  }

  const calculated = calculateInvoiceTotals({
    items: input.items,
    discountType: input.discountType,
    discountValue: input.discountValue,
    amountPaid: 0,
  });

  if (input.finalize) {
    for (const it of calculated.items) {
      if (it.is_missing_price) {
        throw new Error(`Item '${it.description}' has a missing price. A valid unit price is required before finalizing.`);
      }
    }
  }

  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const randPart = crypto.randomUUID().slice(0, 6).toUpperCase();
  const invoiceNumber = `INV-${datePart}-${randPart}`;
  const nowIso = new Date().toISOString();
  const status = input.finalize ? "ISSUED" : "DRAFT";

  const invoiceInsertData: Record<string, unknown> = {
    clinic_id: clinicId,
    patient_id: patient?.id ?? null,
    appointment_id: input.appointmentId || null,
    invoice_number: invoiceNumber,
    status,
    subtotal: calculated.subtotal,
    tax: 0,
    discount: calculated.totalDiscount,
    total_amount: calculated.totalAmount,
    amount_paid: 0,
    amount_due: calculated.totalAmount,
    issued_at: status === "ISSUED" ? nowIso : null,
    created_by: userId,
    customer_type: isWalkIn ? "WALK_IN" : "PATIENT",
    customer_name: isWalkIn ? (input.customerName?.trim() || null) : null,
    customer_phone: isWalkIn ? (input.customerPhone?.trim() || null) : null,
  };

  let invRes = await db
    .from("invoices")
    .insert(invoiceInsertData as unknown as never)
    .select("*")
    .single();

  if (invRes.error && invRes.error.code === "42703") {
    const { customer_type: _ct, customer_name: _cn, customer_phone: _cp, ...baseData } = invoiceInsertData;
    invRes = await db.from("invoices").insert(baseData as unknown as never).select("*").single();
  }

  if (invRes.error || !invRes.data) {
    throw new Error(invRes.error?.message || "Failed to create invoice.");
  }
  const createdInv = invRes.data;

  const itemsToInsert = calculated.items.map((it) => ({
    invoice_id: createdInv.id,
    description: it.description,
    quantity: it.quantity,
    unit_price: it.unit_price,
    total: it.total,
    is_free: Boolean(it.is_free),
  }));

  let { error: itemsErr } = await db.from("invoice_items").insert(itemsToInsert);
  if (itemsErr && (itemsErr.code === "42703" || itemsErr.message?.includes("is_free"))) {
    const fallbackItems = itemsToInsert.map(({ is_free: _ignored, ...rest }) => rest);
    const retryRes = await db.from("invoice_items").insert(fallbackItems as unknown as never);
    itemsErr = retryRes.error;
  }
  if (itemsErr) {
    // Best-effort cleanup via caller RLS before failing closed
    await db.from("invoices").delete().eq("id", createdInv.id).eq("clinic_id", clinicId);
    throw new Error(itemsErr.message || "Failed to save invoice line items.");
  }

  await db.from("audit_logs").insert({
    clinic_id: clinicId,
    user_id: userId,
    action: "INVOICE_CREATED",
    entity_type: "invoices",
    entity_id: createdInv.id,
    metadata: {
      invoice_number: invoiceNumber,
      subtotal: calculated.subtotal,
      discount: calculated.totalDiscount,
      total_amount: calculated.totalAmount,
      status,
      customer_type: isWalkIn ? "WALK_IN" : "PATIENT",
      customer_name: isWalkIn ? (input.customerName?.trim() || null) : null,
    },
  });

  return {
    ...createdInv,
    customer_type: isWalkIn ? "WALK_IN" : "PATIENT",
    customer_name: isWalkIn ? (input.customerName?.trim() || null) : null,
    customer_phone: isWalkIn ? (input.customerPhone?.trim() || null) : null,
    patient,
    appointment: null,
    items: calculated.items.map((it, idx) => ({
      id: `item-${idx}`,
      invoice_id: createdInv.id,
      description: it.description,
      quantity: it.quantity,
      unit_price: it.unit_price,
      total: it.total,
      is_free: Boolean(it.is_free),
      created_at: nowIso,
    })),
    payments: [],
  };
}

// -------------------------------------------------------------
// 9. Patient Portal: Appointments, Invoices & Profile Summary
// -------------------------------------------------------------

export async function listPatientAppointments(
  db: Client,
  userId: string,
  clinicId?: string
): Promise<PatientAppointmentWithDetails[]> {
  let patientQuery = db.from("patients").select("id, clinic_id").eq("user_id", userId);
  if (clinicId) patientQuery = patientQuery.eq("clinic_id", clinicId);

  const { data: patients } = await patientQuery;
  const patientIds = (patients ?? []).map((p) => p.id);
  if (patientIds.length === 0) return [];

  let q = db
    .from("appointments")
    .select(`
      *,
      clinic:clinics(id, name, phone, address),
      doctor:doctor_profiles(id, specialization, department, user_id)
    `)
    .in("patient_id", patientIds)
    .order("scheduled_start", { ascending: false });

  if (clinicId) {
    q = q.eq("clinic_id", clinicId);
  }

  const { data: appts, error } = await q;
  if (error || !appts) return [];

  const clinicIds = Array.from(new Set(appts.map((a) => a.clinic_id)));
  const nameMap = new Map<string, string>();
  for (const cId of clinicIds) {
    const map = await readDoctorNameMap(db, cId);
    map.forEach((val: string, key: string) => nameMap.set(key, val));
  }

  return appts.map((a) => ({
    ...a,
    doctor: a.doctor
      ? {
          ...a.doctor,
          display_name: nameMap.get(a.doctor.user_id) ?? "Doctor",
        }
      : null,
  }));
}

export async function getPatientProfileSummary(
  db: Client,
  userId: string
): Promise<PatientProfileSummary> {
  const [profileRes, patientsRes] = await Promise.all([
    db.from("profiles").select("id, display_name, phone, status").eq("id", userId).maybeSingle(),
    db.from("patients").select("*, clinic:clinics(id, name)").eq("user_id", userId),
  ]);

  return {
    profile: profileRes.data ?? {
      id: userId,
      display_name: null,
      phone: null,
      status: "ACTIVE",
    },
    patientRecords: (patientsRes.data ?? []) as unknown as never,
  };
}

export async function listPatientInvoices(
  db: Client,
  userId: string,
  clinicId?: string
): Promise<InvoiceWithDetails[]> {
  let patientQuery = db.from("patients").select("id, clinic_id").eq("user_id", userId);
  if (clinicId) patientQuery = patientQuery.eq("clinic_id", clinicId);

  const { data: patients } = await patientQuery;
  const patientIds = (patients ?? []).map((p) => p.id);
  if (patientIds.length === 0) return [];

  let q = db
    .from("invoices")
    .select(`
      *,
      clinic:clinics(id, name, phone, address),
      patient:patients(id, patient_number, first_name, last_name, phone),
      appointment:appointments(id, scheduled_start, scheduled_end, appointment_type)
    `)
    .in("patient_id", patientIds)
    .order("created_at", { ascending: false });

  if (clinicId) {
    q = q.eq("clinic_id", clinicId);
  }

  const { data: invoices, error } = await q;
  if (error || !invoices) return [];

  const invoiceIds = invoices.map((i) => i.id);
  if (invoiceIds.length === 0) return [];

  const [itemsRes, paymentsRes] = await Promise.all([
    db.from("invoice_items").select("*").in("invoice_id", invoiceIds),
    db.from("payments").select("*").in("invoice_id", invoiceIds).order("created_at", { ascending: false }),
  ]);

  const itemsMap = new Map<string, InvoiceItemRow[]>();
  for (const item of itemsRes.data ?? []) {
    const list = itemsMap.get(item.invoice_id) ?? [];
    list.push(item);
    itemsMap.set(item.invoice_id, list);
  }

  const paymentsMap = new Map<string, PaymentRow[]>();
  for (const p of paymentsRes.data ?? []) {
    if (p.invoice_id) {
      const list = paymentsMap.get(p.invoice_id) ?? [];
      list.push(p);
      paymentsMap.set(p.invoice_id, list);
    }
  }

  return invoices.map((inv) => ({
    ...inv,
    items: itemsMap.get(inv.id) ?? [],
    payments: paymentsMap.get(inv.id) ?? [],
  }));
}

export async function listPatientPayments(
  db: Client,
  userId: string,
  clinicId?: string
): Promise<PatientPaymentWithDetails[]> {
  let patientQuery = db.from("patients").select("id, clinic_id").eq("user_id", userId);
  if (clinicId) patientQuery = patientQuery.eq("clinic_id", clinicId);

  const { data: patients } = await patientQuery;
  const patientIds = (patients ?? []).map((p) => p.id);
  if (patientIds.length === 0) return [];

  let q = db
    .from("payments")
    .select(`
      *,
      clinic:clinics(id, name, phone, address),
      invoice:invoices(id, invoice_number, total_amount, amount_paid, amount_due, status, issued_at)
    `)
    .in("patient_id", patientIds)
    .order("created_at", { ascending: false });

  if (clinicId) {
    q = q.eq("clinic_id", clinicId);
  }

  const { data: payments, error } = await q;
  if (error || !payments) return [];
  return payments as unknown as never;
}

export async function getPatientMedicalHistory(
  db: Client,
  userId: string,
  clinicId?: string
): Promise<PatientMedicalHistoryRecord> {
  // 1. Resolve patient record(s) linked to caller's authenticated user_id
  let patientQuery = db
    .from("patients")
    .select(`
      id,
      clinic_id,
      patient_number,
      first_name,
      last_name,
      date_of_birth,
      gender,
      phone,
      email,
      address,
      emergency_contact_name,
      emergency_contact_phone,
      notes,
      clinic:clinics(id, name, phone, address)
    `)
    .eq("user_id", userId);

  if (clinicId) {
    patientQuery = patientQuery.eq("clinic_id", clinicId);
  }

  const { data: patients, error: patientError } = await patientQuery;

  if (patientError || !patients || patients.length === 0) {
    return {
      patient: null,
      encounters: [],
      vitalsHistory: [],
      prescriptions: [],
    };
  }

  const patientIds = patients.map((p) => p.id);
  const primaryPatient = (clinicId ? patients.find((p) => p.clinic_id === clinicId) : null) || patients[0];

  // 2. Fetch consultations for the caller's patient IDs
  let consultQuery = db
    .from("consultations")
    .select(`
      *,
      clinic:clinics(id, name, phone, address),
      doctor:doctor_profiles(id, specialization, department, user_id),
      appointment:appointments(id, scheduled_start, scheduled_end, appointment_type, status, reason)
    `)
    .in("patient_id", patientIds)
    .eq("status", "COMPLETED")
    .order("created_at", { ascending: false });

  if (clinicId) {
    consultQuery = consultQuery.eq("clinic_id", clinicId);
  }

  // 3. Fetch vitals for the caller's patient IDs
  let vitalsQuery = db
    .from("vitals")
    .select(`
      *,
      clinic:clinics(id, name)
    `)
    .in("patient_id", patientIds)
    .order("recorded_at", { ascending: false });

  if (clinicId) {
    vitalsQuery = vitalsQuery.eq("clinic_id", clinicId);
  }

  // 4. Fetch prescriptions reusing listPatientPrescriptions
  const [consultRes, vitalsRes, prescriptions] = await Promise.all([
    consultQuery,
    vitalsQuery,
    listPatientPrescriptions(db, userId, clinicId),
  ]);

  const consultations = (consultRes.data ?? []) as unknown as Array<PatientMedicalHistoryEncounter & { doctor?: { user_id?: string | null } | null }>;
  const vitalsRows = (vitalsRes.data ?? []) as unknown as PatientMedicalHistoryRecord["vitalsHistory"];

  // 5. Load doctor name maps for clinic IDs
  const clinicIds = Array.from(new Set(consultations.map((c) => c.clinic_id as string)));
  const nameMap = new Map<string, string>();
  for (const cId of clinicIds) {
    const map = await readDoctorNameMap(db, cId);
    map.forEach((val: string, key: string) => nameMap.set(key, val));
  }

  // 6. Map encounters
  const encounters: PatientMedicalHistoryEncounter[] = consultations.map((c) => {
    const doctor = c.doctor
      ? {
          ...c.doctor,
          display_name: c.doctor.user_id ? nameMap.get(c.doctor.user_id) ?? "Doctor" : "Doctor",
        }
      : null;

    const linkedVitals = vitalsRows.find(
      (v) =>
        (v.consultation_id && v.consultation_id === c.id) ||
        (c.appointment_id && v.appointment_id && v.appointment_id === c.appointment_id)
    ) ?? null;

    const linkedPrescriptions = prescriptions
      .filter(
        (rx) => rx.consultation_id === c.id || (rx.consultation && rx.consultation.id === c.id)
      )
      .map((rx) => ({
        ...rx,
        clinic: rx.clinic || c.clinic || null,
      }));

    return {
      id: c.id,
      clinic_id: c.clinic_id,
      patient_id: c.patient_id,
      doctor_profile_id: c.doctor_profile_id,
      appointment_id: c.appointment_id,
      chief_complaint: c.chief_complaint,
      assessment: c.assessment,
      clinical_notes: c.clinical_notes,
      follow_up_date: c.follow_up_date,
      follow_up_notes: c.follow_up_notes,
      status: c.status,
      completed_at: c.completed_at,
      created_at: c.created_at,
      clinic: c.clinic ?? null,
      doctor,
      appointment: c.appointment ?? null,
      vitals: linkedVitals,
      prescriptions: linkedPrescriptions,
    };
  });

  const vitalsHistory = vitalsRows.map((v) => {
    const linkedConsult = consultations.find((c) => c.id === v.consultation_id);
    return {
      ...v,
      consultationDate: linkedConsult?.created_at ?? null,
      clinic: v.clinic ?? null,
    };
  });

  return {
    patient: primaryPatient
      ? {
          id: primaryPatient.id,
          clinic_id: primaryPatient.clinic_id,
          patient_number: primaryPatient.patient_number,
          first_name: primaryPatient.first_name,
          last_name: primaryPatient.last_name,
          date_of_birth: primaryPatient.date_of_birth,
          gender: primaryPatient.gender,
          phone: primaryPatient.phone,
          email: primaryPatient.email,
          address: primaryPatient.address,
          emergency_contact_name: primaryPatient.emergency_contact_name,
          emergency_contact_phone: primaryPatient.emergency_contact_phone,
          notes: primaryPatient.notes,
          clinic: (primaryPatient as unknown as { clinic?: { id: string; name: string } | null }).clinic ?? null,
        }
      : null,
    encounters,
    vitalsHistory,
    prescriptions,
  };
}


