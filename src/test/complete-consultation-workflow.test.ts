import { describe, expect, it, vi } from "vitest";
import type { Database } from "@/integrations/supabase/types";
import {
  saveOrCompleteDoctorConsultation,
  startDoctorConsultation,
} from "@/lib/clinical.server";
import {
  callNextPatient,
  cancelAppointment,
  rescheduleAppointment,
  transitionQueueEntry,
} from "@/lib/appointments.server";
import { isValidQueueTransition } from "@/lib/appointments";

const clinicId = "11111111-1111-4111-8111-111111111111";
const otherClinicId = "99999999-9999-4999-9999-999999999999";
const doctorId = "22222222-2222-4222-8222-222222222222";
const otherDoctorId = "33333333-3333-4333-8333-333333333333";
const patientId = "44444444-4444-4444-8444-444444444444";
const appointmentId = "55555555-5555-4555-8555-555555555555";
const consultationId = "66666666-6666-4666-8666-666666666666";
const prescriptionId = "77777777-7777-4777-8777-777777777777";
const invoiceId = "88888888-8888-4888-8888-888888888888";
const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherUserId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface MockOptions {
  role?: "OWNER" | "DOCTOR" | "STAFF" | "NONE";
  callerDoctorProfileId?: string;
  appointmentDoctorProfileId?: string;
  consultationDoctorProfileId?: string;
  prescriptionDoctorProfileId?: string;
  doctorStatus?: "ACTIVE" | "INACTIVE";
  consultationStatus?: "DRAFT" | "IN_PROGRESS" | "COMPLETED";
  prescriptionStatus?: "ACTIVE" | "COMPLETED";
  appointmentStatus?: Database["public"]["Enums"]["appointment_status"];
  queueStatus?: "WAITING" | "CALLED" | "IN_CONSULTATION" | "COMPLETED" | "SKIPPED" | "CANCELLED";
  existingInvoice?: boolean;
  emptyExistingInvoice?: boolean;
  hasWaitingPatient?: boolean;
  hasOtherCalledPatient?: boolean;
  failPrescriptionItemsInsert?: boolean;
  simulateRpcSuccess?: boolean;
  simulateRpcError?: { code: string; message: string };
  simulateMissingRpc?: boolean;
}

function createConsultationMock(options: MockOptions = {}) {
  const role = options.role ?? "DOCTOR";
  const callerDoctorId = options.callerDoctorProfileId ?? doctorId;
  const apptDoctorId = options.appointmentDoctorProfileId ?? doctorId;
  const consultDoctorId = options.consultationDoctorProfileId ?? apptDoctorId;
  const prescriptionDoctorId = options.prescriptionDoctorProfileId ?? consultDoctorId;

  const appointmentRow = {
    id: appointmentId,
    clinic_id: clinicId,
    patient_id: patientId,
    doctor_profile_id: apptDoctorId,
    scheduled_start: "2026-11-05T09:00:00+05:30",
    scheduled_end: "2026-11-05T09:30:00+05:30",
    status: (options.appointmentStatus ?? "CHECKED_IN") as Database["public"]["Enums"]["appointment_status"],
    reason: "Cough and cold",
    notes: null as string | null,
    patient: {
      id: patientId,
      patient_number: "P-500",
      first_name: "Anita",
      last_name: "Sharma",
    },
    doctor: {
      id: apptDoctorId,
      specialization: "General Physician",
      user_id: userId,
    },
  };

  const consultRow = {
    id: consultationId,
    clinic_id: clinicId,
    patient_id: patientId,
    doctor_profile_id: consultDoctorId,
    appointment_id: appointmentId,
    status: options.consultationStatus ?? "IN_PROGRESS",
    chief_complaint: "Persistent dry cough",
    assessment: "Upper respiratory tract infection",
    clinical_notes: "Advised hydration and rest",
    follow_up_date: "2026-11-12",
    follow_up_notes: "Return if symptoms worsen",
    completed_at: options.consultationStatus === "COMPLETED" ? "2026-11-05T10:00:00Z" : null,
    created_at: "2026-11-05T09:00:00Z",
    updated_at: "2026-11-05T09:00:00Z",
  };

  const prescriptionRow = {
    id: prescriptionId,
    clinic_id: clinicId,
    patient_id: patientId,
    doctor_profile_id: prescriptionDoctorId,
    consultation_id: consultationId,
    prescription_date: "2026-11-05",
    status: options.prescriptionStatus ?? "ACTIVE",
    instructions: "Take after food",
    created_at: "2026-11-05T09:00:00Z",
    updated_at: "2026-11-05T09:00:00Z",
  };

  const invoiceRow = {
    id: invoiceId,
    clinic_id: clinicId,
    patient_id: patientId,
    appointment_id: appointmentId,
    invoice_number: "INV-20261105-ABC123",
    status: "ISSUED" as const,
    subtotal: 700,
    tax: 0,
    discount: 0,
    total_amount: 700,
    amount_paid: 0,
    amount_due: 700,
    issued_at: "2026-11-05T10:00:00Z",
    created_by: userId,
    created_at: "2026-11-05T10:00:00Z",
    updated_at: "2026-11-05T10:00:00Z",
  };

  const queueRow = {
    id: "queue-entry-101",
    clinic_id: clinicId,
    appointment_id: appointmentId,
    doctor_profile_id: apptDoctorId,
    queue_date: "2026-11-05",
    queue_number: 1,
    status: options.queueStatus ?? "IN_CONSULTATION",
    checked_in_at: "2026-11-05T08:30:00Z",
    called_at: "2026-11-05T08:50:00Z",
    consultation_started_at: "2026-11-05T09:00:00Z",
    completed_at: options.queueStatus === "COMPLETED" ? "2026-11-05T10:00:00Z" : null,
  };

  const nextWaitingQueueRow: {
    id: string;
    clinic_id: string;
    appointment_id: string;
    doctor_profile_id: string;
    queue_date: string;
    queue_number: number;
    status: "WAITING" | "CALLED" | "IN_CONSULTATION" | "COMPLETED" | "SKIPPED" | "CANCELLED";
    checked_in_at: string;
    called_at: string | null;
    consultation_started_at: string | null;
    completed_at: string | null;
  } = {
    id: "queue-entry-102",
    clinic_id: clinicId,
    appointment_id: "appointment-next-202",
    doctor_profile_id: apptDoctorId,
    queue_date: "2026-11-05",
    queue_number: 2,
    status: "WAITING",
    checked_in_at: "2026-11-05T08:45:00Z",
    called_at: null,
    consultation_started_at: null,
    completed_at: null,
  };

  type MockTableRow = {
    medicine_name?: string;
    action?: string;
    metadata?: { old_status?: string; new_status?: string; [key: string]: unknown };
    discount?: number;
    subtotal?: number;
    total_amount?: number;
    amount_due?: number;
    total?: number;
    [key: string]: unknown;
  };
  const callLog: Array<{ operation: string; args: unknown[] }> = [];
  const insertedRows: Record<string, MockTableRow[]> = {};
  const updatedRows: Record<string, MockTableRow[]> = {};

  const from = (table: string) => {
    const filters: Record<string, unknown> = {};
    const neqFilters: Record<string, unknown> = {};
    let pendingInsert: ({ status?: string; [key: string]: unknown }) | Array<{ status?: string; [key: string]: unknown }> | null = null;
    let pendingUpdate: { status?: string; [key: string]: unknown } | null = null;

    const chain: {
      single?: () => Promise<unknown>;
      maybeSingle?: () => Promise<unknown>;
      then?: (resolve: (val: unknown) => unknown) => void;
      [key: string]: unknown;
    } = {};
    for (const m of ["select", "insert", "update", "delete", "order", "eq", "neq", "in", "limit"]) {
      chain[m] = (...args: unknown[]) => {
        callLog.push({ operation: `${table}.${m}`, args });
        if (m === "eq" || m === "in") {
          filters[args[0] as string] = args[1];
        }
        if (m === "neq") {
          neqFilters[args[0] as string] = args[1];
        }
        if (m === "insert") {
          pendingInsert = args[0] as Record<string, unknown> | Record<string, unknown>[] | null;
          if (!insertedRows[table]) insertedRows[table] = [];
          if (Array.isArray(args[0])) {
            insertedRows[table].push(...args[0]);
          } else {
            insertedRows[table].push(args[0] as MockTableRow);
          }
        }
        if (m === "update") {
          pendingUpdate = args[0] as Record<string, unknown> | null;
          if (!updatedRows[table]) updatedRows[table] = [];
          updatedRows[table].push(args[0] as MockTableRow);
          if (table === "appointments") {
            Object.assign(appointmentRow, args[0]);
          }
          if (table === "queue_entries") {
            if (filters["id"] === nextWaitingQueueRow.id) {
              Object.assign(nextWaitingQueueRow, args[0]);
            } else {
              Object.assign(queueRow, args[0]);
            }
          }
        }
        return chain;
      };
    }

    chain.single = async () => {
      if (table === "appointments") {
        return {
          data: { ...appointmentRow, ...(pendingUpdate ?? {}) },
          error: null,
        };
      }
      if (table === "consultations") {
        return { data: { ...consultRow, ...(pendingUpdate ?? {}) }, error: null };
      }
      if (table === "prescriptions") {
        return { data: { ...prescriptionRow, ...(pendingUpdate ?? {}) }, error: null };
      }
      if (table === "invoices") {
        return {
          data: {
            ...invoiceRow,
            ...(pendingInsert ?? pendingUpdate ?? {}),
          },
          error: null,
        };
      }
      if (table === "queue_entries") {
        const isNextWaiting = filters["id"] === nextWaitingQueueRow.id;
        return {
          data: isNextWaiting
            ? { ...nextWaitingQueueRow, ...(pendingUpdate ?? {}) }
            : { ...queueRow, ...(pendingUpdate ?? {}) },
          error: null,
        };
      }
      return { data: pendingInsert ?? {}, error: null };
    };

    chain.maybeSingle = async () => {
      if (table === "appointments") {
        if (neqFilters["id"] === appointmentId || neqFilters["id"] === appointmentRow.id) {
          return { data: null, error: null };
        }
        if (filters["scheduled_start"] && filters["scheduled_start"] !== appointmentRow.scheduled_start) {
          return { data: null, error: null };
        }
        return {
          data: { ...appointmentRow, ...(pendingUpdate ?? {}) },
          error: null,
        };
      }
      if (table === "profiles") {
        if (options.role === "NONE") {
          return { data: null, error: null };
        }
        return { data: { platform_role: "USER", status: "ACTIVE" }, error: null };
      }
      if (table === "clinic_members") {
        if (options.role === "NONE") {
          return { data: null, error: null };
        }
        return { data: { role, status: "ACTIVE" }, error: null };
      }
      if (table === "doctor_profiles") {
        if (options.doctorStatus === "INACTIVE") {
          return { data: null, error: null };
        }
        if (filters["id"] === apptDoctorId) {
          return {
            data: {
              id: apptDoctorId,
              user_id: userId,
              clinic_id: clinicId,
              consultation_fee: 500,
              status: "ACTIVE",
              specialization: "General Physician",
              availability: {},
            },
            error: null,
          };
        }
        return {
          data: {
            id: callerDoctorId,
            user_id: userId,
            clinic_id: clinicId,
            consultation_fee: 500,
            status: "ACTIVE",
            specialization: "General Physician",
            availability: {},
          },
          error: null,
        };
      }
      if (table === "consultations") {
        return { data: consultRow, error: null };
      }
      if (table === "prescriptions") {
        return { data: prescriptionRow, error: null };
      }
      if (table === "invoices") {
        if (options.emptyExistingInvoice) {
          return {
            data: {
              ...invoiceRow,
              subtotal: 0,
              discount: 0,
              total_amount: 0,
              amount_paid: 0,
              amount_due: 0,
            },
            error: null,
          };
        }
        return {
          data: options.existingInvoice ? invoiceRow : null,
          error: null,
        };
      }
      if (table === "clinics") {
        return {
          data: {
            id: clinicId,
            timezone: "Asia/Kolkata",
            working_hours: {},
          },
          error: null,
        };
      }
      if (table === "queue_entries") {
        if (options.hasOtherCalledPatient) {
          const statusFilter = filters["status"];
          if (
            statusFilter === "CALLED" ||
            (Array.isArray(statusFilter) && statusFilter.includes("CALLED"))
          ) {
            return {
              data: {
                id: "queue-entry-other-called",
                clinic_id: clinicId,
                doctor_profile_id: apptDoctorId,
                queue_date: "2026-11-05",
                queue_number: 99,
                status: "CALLED",
              },
              error: null,
            };
          }
        }
        if (filters["status"]) {
          const statusFilter = filters["status"];
          const matchesQueue = (Array.isArray(statusFilter)
            ? statusFilter.includes(queueRow.status)
            : queueRow.status === statusFilter) && neqFilters["id"] !== queueRow.id;
          const matchesNext = (Array.isArray(statusFilter)
            ? statusFilter.includes(nextWaitingQueueRow.status)
            : nextWaitingQueueRow.status === statusFilter) && neqFilters["id"] !== nextWaitingQueueRow.id;

          if (filters["id"] === queueRow.id || filters["appointment_id"] === appointmentId) {
            return { data: matchesQueue ? { ...queueRow } : null, error: null };
          }
          if (statusFilter === "WAITING") {
            return {
              data: options.hasWaitingPatient && nextWaitingQueueRow.status === "WAITING" && neqFilters["id"] !== nextWaitingQueueRow.id
                ? { ...nextWaitingQueueRow }
                : null,
              error: null,
            };
          }
          if (matchesNext) {
            return { data: { ...nextWaitingQueueRow }, error: null };
          }
          if (matchesQueue) {
            return { data: { ...queueRow }, error: null };
          }
          return { data: null, error: null };
        }
        if (filters["id"] === nextWaitingQueueRow.id && neqFilters["id"] !== nextWaitingQueueRow.id) {
          return { data: options.hasWaitingPatient ? { ...nextWaitingQueueRow } : null, error: null };
        }
        if (neqFilters["id"] === queueRow.id) {
          return { data: null, error: null };
        }
        return { data: { ...queueRow }, error: null };
      }
      return { data: null, error: null };
    };

    chain.then = (resolve: (val: unknown) => unknown) => {
      if (table === "prescription_items") {
        if (pendingInsert && options.failPrescriptionItemsInsert) {
          resolve({ data: null, error: { code: "42501", message: "Failed to persist items" } });
          return;
        }
        resolve({ data: [], error: null });
        return;
      }
      if (table === "invoice_items") {
        resolve({ data: [], error: null });
        return;
      }
      if (table === "appointments") {
        resolve({ data: [], count: 0, error: null });
        return;
      }
      if (table === "queue_entries") {
        const statusFilter = filters["status"];
        const matchesQueue =
          !statusFilter ||
          (Array.isArray(statusFilter)
            ? statusFilter.includes(queueRow.status)
            : queueRow.status === statusFilter);
        const results = [];
        if (matchesQueue && (!filters["appointment_id"] || filters["appointment_id"] === appointmentId)) {
          results.push({ ...queueRow });
        }
        if (options.hasWaitingPatient && nextWaitingQueueRow.status === "WAITING") {
          results.push({ ...nextWaitingQueueRow });
        }
        resolve({ data: results, count: results.length, error: null });
        return;
      }
      resolve({ data: [], error: null });
    };

    return chain;
  };

  const rpc = (
    fn: string,
    args: {
      p_assessment?: string;
      p_queue_entry_id?: string;
      p_new_status?: string;
      p_reason?: string;
      p_new_start?: string;
      p_new_end?: string;
      p_resulting_status?: string;
      p_updated_notes?: string;
      [key: string]: unknown;
    },
  ) => {
    callLog.push({ operation: `rpc.${fn}`, args: [args] });
    if (fn === "clinic_is_operational") {
      return Promise.resolve({ data: true, error: null });
    }
    if (fn === "call_next_queue_patient") {
      if (options.simulateRpcError) {
        return Promise.resolve({ data: null, error: options.simulateRpcError });
      }
      if (options.simulateMissingRpc) {
        return Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: "function call_next_queue_patient not found" },
        });
      }
      if (options.hasWaitingPatient && nextWaitingQueueRow.status === "WAITING") {
        nextWaitingQueueRow.status = "CALLED";
        nextWaitingQueueRow.called_at = new Date().toISOString();
        if (!insertedRows["audit_logs"]) insertedRows["audit_logs"] = [];
        insertedRows["audit_logs"].push({
          action: "QUEUE_STATUS_TRANSITION",
          entity_type: "queue_entries",
          entity_id: nextWaitingQueueRow.id,
          metadata: {
            old_status: "WAITING",
            new_status: "CALLED",
            doctor_profile_id: apptDoctorId,
          },
        });
        return Promise.resolve({
          data: { ...nextWaitingQueueRow },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    }
    if (fn === "complete_doctor_consultation") {
      if (options.simulateRpcError) {
        return Promise.resolve({ data: null, error: options.simulateRpcError });
      }
      if (options.simulateMissingRpc) {
        return Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: "function complete_doctor_consultation not found" },
        });
      }
      if (options.simulateRpcSuccess) {
        const inv = options.emptyExistingInvoice
          ? { ...invoiceRow, subtotal: 0, discount: 0, total_amount: 0, amount_paid: 0, amount_due: 0 }
          : invoiceRow;
        return Promise.resolve({
          data: {
            consultation: { ...consultRow, status: "COMPLETED", assessment: args.p_assessment },
            prescription: { ...prescriptionRow, status: "COMPLETED" },
            invoice: inv,
            invoice_created: !options.existingInvoice && !options.emptyExistingInvoice,
            nextQueueEntry:
              options.hasWaitingPatient && !options.hasOtherCalledPatient
                ? { id: nextWaitingQueueRow.id, queue_number: 2 }
                : null,
          },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    }
    if (fn === "transition_queue_entry") {
      if (options.simulateRpcError) {
        return Promise.resolve({ data: null, error: options.simulateRpcError });
      }
      if (options.simulateMissingRpc) {
        return Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: "function transition_queue_entry not found" },
        });
      }
      const target = args.p_queue_entry_id === nextWaitingQueueRow.id ? nextWaitingQueueRow : queueRow;
      const oldStatus = target.status;
      target.status = (args.p_new_status ?? "WAITING") as typeof target.status;
      if (!updatedRows["queue_entries"]) updatedRows["queue_entries"] = [];
      updatedRows["queue_entries"].push({ ...target });
      if (!insertedRows["audit_logs"]) insertedRows["audit_logs"] = [];
      insertedRows["audit_logs"].push({
        action: "QUEUE_STATUS_TRANSITION",
        entity_type: "queue_entries",
        entity_id: target.id,
        metadata: {
          old_status: oldStatus as string,
          new_status: args.p_new_status ?? "",
          doctor_profile_id: apptDoctorId,
        },
      });
      return Promise.resolve({
        data: { ...target },
        error: null,
      });
    }
    if (fn === "cancel_appointment_atomic") {
      if (options.simulateRpcError) {
        return Promise.resolve({ data: null, error: options.simulateRpcError });
      }
      if (options.simulateMissingRpc) {
        return Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: "function cancel_appointment_atomic not found" },
        });
      }
      appointmentRow.status = "CANCELLED";
      if (args.p_reason) {
        appointmentRow.notes = `Cancellation reason: ${args.p_reason}`;
      }
      if (queueRow.status === "WAITING" || queueRow.status === "CALLED") {
        queueRow.status = "CANCELLED";
        if (!updatedRows["queue_entries"]) updatedRows["queue_entries"] = [];
        updatedRows["queue_entries"].push({ ...queueRow });
        if (!insertedRows["audit_logs"]) insertedRows["audit_logs"] = [];
        insertedRows["audit_logs"].push({
          action: "QUEUE_STATUS_TRANSITION",
          entity_type: "queue_entries",
          entity_id: queueRow.id,
          metadata: { old_status: "WAITING", new_status: "CANCELLED", doctor_profile_id: apptDoctorId },
        });
      }
      if (!insertedRows["audit_logs"]) insertedRows["audit_logs"] = [];
      insertedRows["audit_logs"].push({
        action: "APPOINTMENT_CANCELLED",
        entity_type: "appointments",
        entity_id: appointmentRow.id,
        metadata: { reason: args.p_reason },
      });
      return Promise.resolve({
        data: { ...appointmentRow },
        error: null,
      });
    }
    if (fn === "reschedule_appointment_atomic") {
      if (options.simulateRpcError) {
        return Promise.resolve({ data: null, error: options.simulateRpcError });
      }
      if (options.simulateMissingRpc) {
        return Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: "function reschedule_appointment_atomic not found" },
        });
      }
      appointmentRow.scheduled_start = args.p_new_start ?? "";
      appointmentRow.scheduled_end = args.p_new_end ?? "";
      appointmentRow.status = (args.p_resulting_status ?? "CONFIRMED") as typeof appointmentRow.status;
      if (args.p_updated_notes) {
        appointmentRow.notes = args.p_updated_notes;
      }
      if (queueRow.status === "WAITING" || queueRow.status === "CALLED") {
        queueRow.status = "CANCELLED";
        if (!updatedRows["queue_entries"]) updatedRows["queue_entries"] = [];
        updatedRows["queue_entries"].push({ ...queueRow });
        if (!insertedRows["audit_logs"]) insertedRows["audit_logs"] = [];
        insertedRows["audit_logs"].push({
          action: "QUEUE_STATUS_TRANSITION",
          entity_type: "queue_entries",
          entity_id: queueRow.id,
          metadata: { old_status: "WAITING", new_status: "CANCELLED", doctor_profile_id: apptDoctorId },
        });
      }
      if (!insertedRows["audit_logs"]) insertedRows["audit_logs"] = [];
      insertedRows["audit_logs"].push({
        action: "APPOINTMENT_RESCHEDULED",
        entity_type: "appointments",
        entity_id: appointmentRow.id,
        metadata: {
          old_start: "2026-11-05T09:00:00+05:30",
          old_end: "2026-11-05T09:30:00+05:30",
          new_start: args.p_new_start,
          new_end: args.p_new_end,
          reason: args.p_reason,
        },
      });
      return Promise.resolve({
        data: { ...appointmentRow },
        error: null,
      });
    }
    return Promise.resolve({ data: null, error: null });
  };

  return { from, rpc, callLog, insertedRows, updatedRows };
}

describe("CAREFLOW AI — Complete Consultation Workflow Audit Tests", () => {
  // 1. Doctor completes a consultation successfully
  it("Test 1: Doctor completes a consultation successfully", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      hasWaitingPatient: true,
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Acute Bronchitis",
      medications: [
        { name: "Amoxicillin", dosage: "500mg", frequency: "1-0-1", duration: "5 days" },
      ],
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.prescription.status).toBe("COMPLETED");
    expect(res.invoice).toBeDefined();
    expect(res.nextQueueEntry).toBeDefined();
    expect(res.nextQueueEntry?.queue_number).toBe(2);

    // Verify invoice was generated with fee (500) + medication item
    expect(db.insertedRows["invoices"]).toBeDefined();
    expect(db.insertedRows["invoice_items"]).toBeDefined();
    expect(db.insertedRows["audit_logs"]).toBeDefined();
  });

  // 2. Prescription items are persisted before finalization
  it("Test 2: Prescription items are persisted before prescription finalization", async () => {
    const db = createConsultationMock({ role: "DOCTOR" });

    await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Pharyngitis",
      medications: [
        { name: "Paracetamol", dosage: "650mg", frequency: "1-1-1", duration: "3 days" },
      ],
      finalize: true,
    });

    // Inspect the call order: prescription_items delete/insert must occur BEFORE prescriptions update
    const deleteItemsIdx = db.callLog.findIndex((c) => c.operation === "prescription_items.delete");
    const insertItemsIdx = db.callLog.findIndex((c) => c.operation === "prescription_items.insert");
    const updatePrescriptionIdx = db.callLog.findIndex((c) => c.operation === "prescriptions.update");

    expect(deleteItemsIdx).toBeGreaterThan(-1);
    expect(insertItemsIdx).toBeGreaterThan(-1);
    expect(updatePrescriptionIdx).toBeGreaterThan(-1);

    // Items persistence must precede prescription finalization
    expect(insertItemsIdx).toBeLessThan(updatePrescriptionIdx);

    // Verify items were persisted
    expect(db.insertedRows["prescription_items"]).toBeDefined();
    expect(db.insertedRows["prescription_items"]![0]!.medicine_name).toBe("Paracetamol");
  });

  // 3. Doctor cannot modify a completed prescription
  it("Test 3: Doctor cannot modify a completed consultation or prescription", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      consultationStatus: "COMPLETED",
      prescriptionStatus: "COMPLETED",
    });

    // Attempting to save draft updates on an already completed consultation must fail
    await expect(
      saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Modified Assessment",
        finalize: false,
      })
    ).rejects.toThrow("Cannot modify a completed consultation. Clinical records are finalized upon completion.");
  });

  // 4. Unauthorized users cannot finalize another clinic's consultation
  it("Test 4: Unauthorized users cannot finalize another clinic's consultation or another doctor's consultation", async () => {
    // A. User not a member of the clinic
    const strangerDb = createConsultationMock({ role: "NONE" });
    await expect(
      saveOrCompleteDoctorConsultation(strangerDb as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Access is unavailable for this clinic.");

    // B. Doctor assigned to different profile
    const wrongDoctorDb = createConsultationMock({
      role: "DOCTOR",
      callerDoctorProfileId: doctorId,
      appointmentDoctorProfileId: otherDoctorId, // Appointment belongs to otherDoctorId
    });
    await expect(
      saveOrCompleteDoctorConsultation(wrongDoctorDb as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Unauthorized: Doctor can only modify consultations assigned to their own profile.");
  });

  // 5. Invalid queue transitions are rejected safely
  it("Test 5: Invalid queue transitions are rejected safely by state machine", async () => {
    // Direct transition test of queue state machine
    expect(isValidQueueTransition("COMPLETED", "WAITING")).toBe(false);
    expect(isValidQueueTransition("COMPLETED", "CALLED")).toBe(false);
    expect(isValidQueueTransition("CANCELLED", "IN_CONSULTATION")).toBe(false);
    expect(isValidQueueTransition("WAITING", "COMPLETED")).toBe(false);

    // Test transitionQueueEntry rejects invalid transition
    const db = createConsultationMock({ queueStatus: "COMPLETED" });
    await expect(
      transitionQueueEntry(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, "queue-entry-101", "WAITING")
    ).rejects.toThrow("Cannot transition queue from COMPLETED to WAITING.");
  });

  // 6. Valid queue transitions complete successfully
  it("Test 6: Valid queue transitions complete successfully through valid stages", async () => {
    // A. IN_CONSULTATION -> COMPLETED
    const dbInConsult = createConsultationMock({ queueStatus: "IN_CONSULTATION" });
    const resInConsult = await saveOrCompleteDoctorConsultation(dbInConsult as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis",
      finalize: true,
    });
    expect(resInConsult.consultation.status).toBe("COMPLETED");

    // B. CALLED -> IN_CONSULTATION -> COMPLETED
    const dbCalled = createConsultationMock({ queueStatus: "CALLED" });
    const resCalled = await saveOrCompleteDoctorConsultation(dbCalled as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis",
      finalize: true,
    });
    expect(resCalled.consultation.status).toBe("COMPLETED");

    // C. WAITING -> CALLED -> IN_CONSULTATION -> COMPLETED
    const dbWaiting = createConsultationMock({ queueStatus: "WAITING" });
    const resWaiting = await saveOrCompleteDoctorConsultation(dbWaiting as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis",
      finalize: true,
    });
    expect(resWaiting.consultation.status).toBe("COMPLETED");
  });

  // 7. Invoice creation is not duplicated
  it("Test 7: Invoice creation is not duplicated when an invoice already exists", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      existingInvoice: true, // Invoice already exists for this appointment
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis",
      finalize: true,
    });

    expect(res.invoice).toBeDefined();
    expect(res.invoice?.id).toBe(invoiceId);

    // Verify NO new invoice was inserted
    expect(db.insertedRows["invoices"]).toBeUndefined();
  });

  // 8. Failed finalization rolls back all related database changes
  it("Test 8: Failed finalization rolls back / halts before modifying clinical records", async () => {
    // Missing required diagnosis/assessment
    const db = createConsultationMock({ role: "DOCTOR" });
    await expect(
      saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "   ", // whitespace only
        finalize: true,
      })
    ).rejects.toThrow("Diagnosis/Assessment is required to complete the consultation.");

    // Neither consultation, prescription, appointment, nor invoice was modified or inserted
    expect(db.updatedRows["consultations"]).toBeUndefined();
    expect(db.updatedRows["prescriptions"]).toBeUndefined();
    expect(db.insertedRows["invoices"]).toBeUndefined();

    // Prescription item insert failure halts execution before prescription finalization
    const dbFailItems = createConsultationMock({
      role: "DOCTOR",
      failPrescriptionItemsInsert: true,
    });
    await expect(
      saveOrCompleteDoctorConsultation(dbFailItems as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Valid Diagnosis",
        medications: [{ name: "Medicine A", frequency: "1-0-1" }],
        finalize: true,
      })
    ).rejects.toThrow("Failed to persist prescription items.");

    expect(dbFailItems.updatedRows["prescriptions"]).toBeUndefined();
    expect(dbFailItems.insertedRows["invoices"]).toBeUndefined();
  });

  // 9. Repeated completion requests are handled safely
  it("Test 9: Repeated completion requests are handled safely and idempotently", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      consultationStatus: "COMPLETED",
      prescriptionStatus: "COMPLETED",
      existingInvoice: true,
    });

    // Calling complete again (e.g. repeated button clicks or network retry)
    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Acute Bronchitis",
      finalize: true,
    });

    // Safely returns existing records without throwing or creating duplicate invoices
    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.prescription.status).toBe("COMPLETED");
    expect(res.invoice?.id).toBe(invoiceId);
    expect(db.insertedRows["invoices"]).toBeUndefined();
  });

  // 10. Existing consultation save functionality still works (Save Draft)
  it("Test 10: Existing consultation save functionality still works for drafts", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      consultationStatus: "IN_PROGRESS",
      prescriptionStatus: "ACTIVE",
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Work-in-progress diagnosis",
      clinical_notes: "Patient is resting",
      medications: [
        { name: "Cough Syrup", frequency: "0-0-1", duration: "3 days" },
      ],
      finalize: false, // Save Draft
    });

    // Records saved, but status remains ACTIVE / NOT completed
    expect(res.consultation.assessment).toBe("Work-in-progress diagnosis");
    expect(res.prescription.status).toBe("ACTIVE");
    expect(res.invoice).toBeNull();
    expect(res.nextQueueEntry).toBeNull();

    // Verify items were synced
    expect(db.insertedRows["prescription_items"]).toBeDefined();
    expect(db.insertedRows["prescription_items"]![0]!.medicine_name).toBe("Cough Syrup");
  });

  // 11. Regression Check 1: Queue audit log and auto-call scoping
  it("Test 11: Queue entries with status SKIPPED or CANCELLED are untouched, not audited as COMPLETED, and do not trigger auto-call", async () => {
    // A. SKIPPED queue entry
    const dbSkipped = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "SKIPPED",
      hasWaitingPatient: true,
    });

    const resSkipped = await saveOrCompleteDoctorConsultation(dbSkipped as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis for skipped patient",
      finalize: true,
    });

    expect(resSkipped.consultation.status).toBe("COMPLETED");
    expect(resSkipped.nextQueueEntry).toBeNull(); // Auto-call was NOT triggered

    // Verify queue entry was NOT updated
    expect(dbSkipped.updatedRows["queue_entries"]).toBeUndefined();

    // Verify audit logs did NOT log a QUEUE_STATUS_TRANSITION
    const queueAuditLogsSkipped = (dbSkipped.insertedRows["audit_logs"] ?? []).filter(
      (log) => log.action === "QUEUE_STATUS_TRANSITION"
    );
    expect(queueAuditLogsSkipped).toHaveLength(0);

    // B. CANCELLED queue entry
    const dbCancelled = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "CANCELLED",
      hasWaitingPatient: true,
    });

    const resCancelled = await saveOrCompleteDoctorConsultation(dbCancelled as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis for cancelled patient",
      finalize: true,
    });

    expect(resCancelled.consultation.status).toBe("COMPLETED");
    expect(resCancelled.nextQueueEntry).toBeNull();
    expect(dbCancelled.updatedRows["queue_entries"]).toBeUndefined();

    const queueAuditLogsCancelled = (dbCancelled.insertedRows["audit_logs"] ?? []).filter(
      (log) => log.action === "QUEUE_STATUS_TRANSITION"
    );
    expect(queueAuditLogsCancelled).toHaveLength(0);
  });

  // 12. Regression Check 2: Prescription idempotency and inconsistent clinical record states
  it("Test 12: Inconsistent clinical record states throw explicit error instead of silently succeeding", async () => {
    // A. consultation completed, prescription active (inconsistent)
    const dbInconsistentRx = createConsultationMock({
      role: "DOCTOR",
      consultationStatus: "COMPLETED",
      prescriptionStatus: "ACTIVE",
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbInconsistentRx as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Inconsistent clinical record state: consultation is completed but prescription is not finalized.");

    // B. prescription completed, consultation in_progress (inconsistent)
    const dbInconsistentConsult = createConsultationMock({
      role: "DOCTOR",
      consultationStatus: "IN_PROGRESS",
      prescriptionStatus: "COMPLETED",
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbInconsistentConsult as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Inconsistent clinical record state: prescription is finalized but consultation is not completed.");

    // C. Simulated RPC error for inconsistent state
    const dbRpcInconsistent = createConsultationMock({
      role: "DOCTOR",
      simulateRpcError: {
        code: "22023",
        message: "Inconsistent clinical record state: consultation is completed but prescription is not finalized.",
      },
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbRpcInconsistent as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Inconsistent clinical record state: consultation is completed but prescription is not finalized.");

    // D. Inconsistent state: consultation and prescription completed but invoice is missing
    const dbInconsistentMissingInv = createConsultationMock({
      role: "DOCTOR",
      consultationStatus: "COMPLETED",
      prescriptionStatus: "COMPLETED",
      existingInvoice: false,
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbInconsistentMissingInv as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Inconsistent record state: Consultation is completed but billing invoice is missing.");
  });

  // 13. Regression Check 3: Doctor profile ownership validation on appointments, consultations, and prescriptions
  it("Test 13: Doctor profile ownership validation rejects mismatched doctor on consultation or prescription even if appointment matched", async () => {
    // Caller is doctorId, appointment belongs to doctorId, but consultation belongs to otherDoctorId
    const dbMismatchedConsultDoctor = createConsultationMock({
      role: "DOCTOR",
      callerDoctorProfileId: doctorId,
      appointmentDoctorProfileId: doctorId,
      consultationDoctorProfileId: otherDoctorId,
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbMismatchedConsultDoctor as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Unauthorized: Doctor can only modify consultations assigned to their own profile.");

    // Caller is doctorId, appointment & consultation belong to doctorId, but prescription belongs to otherDoctorId
    const dbMismatchedRxDoctor = createConsultationMock({
      role: "DOCTOR",
      callerDoctorProfileId: doctorId,
      appointmentDoctorProfileId: doctorId,
      consultationDoctorProfileId: doctorId,
      prescriptionDoctorProfileId: otherDoctorId,
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbMismatchedRxDoctor as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Diagnosis",
        finalize: true,
      })
    ).rejects.toThrow("Unauthorized: Doctor can only modify prescriptions assigned to their own profile.");

    // Clinic OWNER can complete consultation even if assigned to a different doctor
    const dbOwner = createConsultationMock({
      role: "OWNER",
      callerDoctorProfileId: doctorId,
      appointmentDoctorProfileId: otherDoctorId,
      consultationDoctorProfileId: otherDoctorId,
    });

    const resOwner = await saveOrCompleteDoctorConsultation(dbOwner as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis by Owner",
      finalize: true,
    });

    expect(resOwner.consultation.status).toBe("COMPLETED");
  });

  // 14. Queue State Machine: Stepwise transitions from WAITING
  it("Test 14: Queue state machine transitions sequentially from WAITING to CALLED to IN_CONSULTATION to COMPLETED", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "WAITING",
      hasWaitingPatient: true,
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Acute Bronchitis",
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.nextQueueEntry).toBeDefined();

    // Verify audit logs recorded sequential transitions
    const queueAuditLogs = (db.insertedRows["audit_logs"] ?? []).filter(
      (log) => log.action === "QUEUE_STATUS_TRANSITION"
    );

    // Should record WAITING -> CALLED, CALLED -> IN_CONSULTATION, IN_CONSULTATION -> COMPLETED, and auto-call WAITING -> CALLED
    expect(queueAuditLogs.length).toBeGreaterThanOrEqual(3);
    const statuses = queueAuditLogs.map((l) => `${l.metadata?.old_status}->${l.metadata?.new_status}`);
    expect(statuses).toContain("WAITING->CALLED");
    expect(statuses).toContain("CALLED->IN_CONSULTATION");
    expect(statuses).toContain("IN_CONSULTATION->COMPLETED");
  });

  // 15. Role Separation: Doctor consultation workflow does not calculate or apply discounts
  it("Test 15: Doctor consultation completion never applies or calculates discounts on the initial invoice", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Hypertension Stage 1",
      medications: [
        {
          name: "Amlodipine 5mg",
          dosage: "5mg",
          frequency: "1-0-0",
          duration: "30 days",
          unit_price: 10,
          quantity: 30,
          discount: 50, // Should be ignored by doctor workflow!
        } as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0],
      ],
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.invoice).toBeDefined();

    // Verify invoice inserted had discount = 0
    const insertedInvoices = db.insertedRows["invoices"];
    expect(insertedInvoices).toBeDefined();
    expect(insertedInvoices![0]!.discount).toBe(0);

    // Verify total = subtotal with no discounts applied in consultation workflow
    // Fee 500 + Meds (10 * 30 = 300) = 800
    expect(insertedInvoices![0]!.subtotal).toBe(800);
    expect(insertedInvoices![0]!.total_amount).toBe(800);
    expect(insertedInvoices![0]!.amount_due).toBe(800);

    // Invoice items must not have discount subtracted
    const insertedItems = db.insertedRows["invoice_items"];
    expect(insertedItems).toBeDefined();
    const rxItem = insertedItems!.find((it) => String(it["description"] ?? "").includes("Amlodipine"));
    expect(rxItem).toBeDefined();
    expect(rxItem!.total).toBe(300); // 10 * 30 without discount
  });

  // 16. Inactive doctor authorization: Inactive doctors are rejected from completing consultations or modifying records
  it("Test 16: Inactive doctor cannot complete consultation or modify clinical records", async () => {
    // A. Direct service layer / fallback rejection
    const dbInactive = createConsultationMock({
      role: "DOCTOR",
      doctorStatus: "INACTIVE",
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbInactive as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Attempted completion by inactive doctor",
        finalize: true,
      })
    ).rejects.toThrow("Active doctor profile not found for this clinic.");

    // B. RPC rejection simulation (42501 Unauthorized)
    const dbRpcInactive = createConsultationMock({
      role: "DOCTOR",
      simulateRpcError: {
        code: "42501",
        message: "Active doctor profile not found for current user",
      },
    });

    await expect(
      saveOrCompleteDoctorConsultation(dbRpcInactive as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Attempted completion via RPC",
        finalize: true,
      })
    ).rejects.toThrow("Active doctor profile not found for current user");

    // Verify no records were inserted or modified
    expect(dbInactive.updatedRows["consultations"]).toBeUndefined();
    expect(dbInactive.updatedRows["prescriptions"]).toBeUndefined();
    expect(dbInactive.insertedRows["invoices"]).toBeUndefined();
  });

  // 17. Queue auto-call suppression: Auto-calling is suppressed when another patient is already CALLED or IN_CONSULTATION
  it("Test 17: Auto-call is safely suppressed when another patient is already CALLED or IN_CONSULTATION", async () => {
    // Another patient is already CALLED for this doctor
    const db = createConsultationMock({
      role: "DOCTOR",
      hasWaitingPatient: true,
      hasOtherCalledPatient: true,
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis completed while other patient is called",
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    // Auto-call must be suppressed
    expect(res.nextQueueEntry).toBeNull();

    // Verify the waiting patient was NOT transitioned to CALLED
    expect(db.updatedRows["queue_entries"]).toBeDefined();
    // Only the consultation's own queue entry was marked COMPLETED
    const transitions = (db.insertedRows["audit_logs"] ?? [])
      .filter((log) => log.action === "QUEUE_STATUS_TRANSITION")
      .map((l) => `${l.metadata?.old_status}->${l.metadata?.new_status}`);
    expect(transitions).not.toContain("WAITING->CALLED");
  });

  // 18. Queue Concurrency: Shared locking and mutual exclusion between doctor completion and receptionist callNextPatient
  it("Test 18: Queue calling prevents concurrent duplicate CALLED patients across doctor auto-call and receptionist", async () => {
    // Receptionist tries to call next patient while a patient is already CALLED
    const dbCalled = createConsultationMock({
      role: "STAFF",
      hasWaitingPatient: true,
      hasOtherCalledPatient: true,
      queueStatus: "COMPLETED",
    });

    await expect(
      callNextPatient(dbCalled as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05")
    ).rejects.toThrow(/already has a patient .* called/i);

    // Receptionist tries to call next patient while doctor is actively in consultation
    const dbInConsult = createConsultationMock({
      role: "STAFF",
      hasWaitingPatient: true,
      queueStatus: "IN_CONSULTATION",
    });

    await expect(
      callNextPatient(dbInConsult as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05")
    ).rejects.toThrow(/already has a patient .* currently in consultation/i);

    // When no patient is called or in consultation, receptionist successfully calls the next WAITING patient
    const dbFree = createConsultationMock({
      role: "STAFF",
      hasWaitingPatient: true,
      queueStatus: "COMPLETED",
    });

    const calledPatient = await callNextPatient(dbFree as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05");
    expect(calledPatient).toBeDefined();
    expect(calledPatient?.id).toBe("queue-entry-102");
    expect(calledPatient?.status).toBe("CALLED");
  });

  // 19. Existing invoice preservation: Existing empty or draft invoice is preserved untouched without duplicate insertion
  it("Test 19: Existing empty or draft invoice is preserved untouched without duplicating lines or altering totals", async () => {
    // Appointment has an existing empty invoice shell created prior to consultation completion
    const db = createConsultationMock({
      role: "DOCTOR",
      emptyExistingInvoice: true,
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis with existing empty invoice shell",
      medications: [
        { name: "Paracetamol", dosage: "500mg", frequency: "1-0-1", duration: "3 days", unit_price: 5, quantity: 6 },
      ],
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.prescription.status).toBe("COMPLETED");
    expect(res.invoice).toBeDefined();
    expect(res.invoice?.id).toBe(invoiceId);

    // Existing invoice shell values are preserved without automated mutation
    expect(res.invoice?.subtotal).toBe(0);
    expect(res.invoice?.total_amount).toBe(0);
    expect(res.invoice?.amount_due).toBe(0);

    // Absolutely NO new invoices or invoice_items were inserted by consultation completion
    expect(db.insertedRows["invoices"]).toBeUndefined();
    expect(db.insertedRows["invoice_items"]).toBeUndefined();

    // Verify RPC contract also returns invoice_created: false
    const dbRpc = createConsultationMock({
      role: "DOCTOR",
      emptyExistingInvoice: true,
      simulateRpcSuccess: true,
    });

    const resRpc = await saveOrCompleteDoctorConsultation(dbRpc as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis via RPC",
      finalize: true,
    });

    expect(resRpc.invoice?.id).toBe(invoiceId);
    expect(resRpc.invoice?.subtotal).toBe(0);
    expect(dbRpc.insertedRows["invoices"]).toBeUndefined();
  });

  // 20. Deadlock prevention: Lock acquisition order when consultation queue entry starts in WAITING status
  it("Test 20: Consultation completion with initially WAITING queue entry executes stepwise transitions safely without deadlock", async () => {
    // Patient's queue entry is still WAITING (e.g. doctor starts consultation directly)
    const db = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "WAITING",
      hasWaitingPatient: true,
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Diagnosis for patient starting from waiting status",
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.prescription.status).toBe("COMPLETED");

    // Verify sequential lifecycle transitions were completed in order
    const transitions = (db.insertedRows["audit_logs"] ?? [])
      .filter((log) => log.action === "QUEUE_STATUS_TRANSITION")
      .map((l) => `${l.metadata?.old_status}->${l.metadata?.new_status}`);

    expect(transitions).toContain("WAITING->CALLED");
    expect(transitions).toContain("CALLED->IN_CONSULTATION");
    expect(transitions).toContain("IN_CONSULTATION->COMPLETED");

    // Auto-call for the next waiting patient also succeeds
    expect(res.nextQueueEntry).toBeDefined();
    expect(res.nextQueueEntry?.id).toBe("queue-entry-102");
  });

  // 21. Two simultaneous receptionist queue-call requests for the same doctor and date serialize safely
  it("Test 21: Two simultaneous receptionist queue-call requests serialize safely with single-active-patient mutual exclusion", async () => {
    const db = createConsultationMock({
      role: "STAFF",
      hasWaitingPatient: true,
      queueStatus: "COMPLETED", // Doctor is not currently in consultation
    });

    // Request 1: First receptionist call succeeds and transitions next patient to CALLED
    const call1 = await callNextPatient(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05");
    expect(call1).toBeDefined();
    expect(call1?.id).toBe("queue-entry-102");
    expect(call1?.status).toBe("CALLED");

    // Request 2: Second concurrent or immediately subsequent call detects active CALLED patient and rejects
    await expect(
      callNextPatient(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05")
    ).rejects.toThrow(/already has a patient .* called/i);
  });

  // 22. Doctor starts consultation while receptionist calls the same patient
  it("Test 22: Doctor starting consultation transitions CALLED patient to IN_CONSULTATION and blocks receptionist from calling another", async () => {
    // Patient has already been called by receptionist
    const db = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "CALLED",
      appointmentStatus: "CHECKED_IN",
      hasWaitingPatient: true,
    });

    // Doctor starts consultation
    const { consultation } = await startDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, appointmentId);
    expect(consultation.status).toBe("IN_PROGRESS");

    // Associated queue entry is now IN_CONSULTATION
    const transitions = (db.insertedRows["audit_logs"] ?? [])
      .filter((log) => log.action === "QUEUE_STATUS_TRANSITION")
      .map((l) => `${l.metadata?.old_status}->${l.metadata?.new_status}`);
    expect(transitions).toContain("CALLED->IN_CONSULTATION");

    // Receptionist attempting to call next patient while doctor is in consultation is rejected
    await expect(
      callNextPatient(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05")
    ).rejects.toThrow(/already has a patient .* currently in consultation/i);
  });

  // 23. Manual queue status changes racing with automatic queue calls
  it("Test 23: Manual queue status change to SKIPPED prevents duplicate auto-call transitions", async () => {
    const db = createConsultationMock({
      role: "STAFF",
      hasWaitingPatient: true,
      queueStatus: "COMPLETED",
    });

    // Receptionist calls the patient and then skips them
    const called = await transitionQueueEntry(
      db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0],
      userId,
      clinicId,
      "queue-entry-102",
      "CALLED"
    );
    expect(called.status).toBe("CALLED");

    const skipped = await transitionQueueEntry(
      db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0],
      userId,
      clinicId,
      "queue-entry-102",
      "SKIPPED"
    );
    expect(skipped.status).toBe("SKIPPED");

    // Calling next patient when the only waiting patient was skipped yields null (no active waiting patient)
    const nextCall = await callNextPatient(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05");
    expect(nextCall).toBeNull();
  });

  // 24. Consultation completion racing with receptionist queue calls
  it("Test 24: Consultation completion auto-call races safely against concurrent receptionist call", async () => {
    const db = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "IN_CONSULTATION",
      hasWaitingPatient: true,
    });

    // Doctor completes consultation, which auto-calls queue-entry-102
    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Pneumonia - completing and calling next",
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");
    expect(res.nextQueueEntry?.id).toBe("queue-entry-102");

    // Receptionist calling next patient immediately after sees that queue-entry-102 is already CALLED
    await expect(
      callNextPatient(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05")
    ).rejects.toThrow(/already has a patient .* called/i);
  });

  // 25. Missing RPC fails safely and fails closed without falling back to direct REST writes
  it("Test 25: Missing RPC procedures fail closed with actionable error instead of executing silent REST fallback", async () => {
    const dbMissingRpc = createConsultationMock({
      role: "DOCTOR",
      hasWaitingPatient: true,
      simulateMissingRpc: true,
      queueStatus: "COMPLETED",
    });

    // Consultation finalization fails closed
    await expect(
      saveOrCompleteDoctorConsultation(dbMissingRpc as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Testing failure closure when RPC is missing",
        finalize: true,
      })
    ).rejects.toThrow(/Database consultation completion procedure unavailable\. Please ensure database migrations are applied\./i);

    // Queue calling fails closed
    await expect(
      callNextPatient(dbMissingRpc as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, doctorId, "2026-11-05")
    ).rejects.toThrow(/Database queue procedure unavailable\. Please ensure database migrations are applied\./i);

    // Queue transition fails closed
    await expect(
      transitionQueueEntry(dbMissingRpc as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, "queue-entry-102", "CALLED")
    ).rejects.toThrow(/Database queue procedure unavailable\. Please ensure database migrations are applied\./i);
  });

  // 26. Global lock acquisition hierarchy ordering verification
  it("Test 26: Lock acquisition hierarchy ordering verification (Advisory -> Queue -> Appointment -> Consultation -> Prescription)", async () => {
    // Note: Vitest unit tests verify caller sequence, function dispatch, and mock call ordering.
    // Genuine transaction-level advisory locks and row-level FOR UPDATE exclusion are enforced
    // by the PostgreSQL database engine when executing migration 20261105150000.
    const db = createConsultationMock({
      role: "DOCTOR",
      queueStatus: "IN_CONSULTATION",
      simulateRpcSuccess: true,
    });

    const res = await saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
      clinicId,
      appointmentId,
      assessment: "Hierarchy Verification Assessment",
      finalize: true,
    });

    expect(res.consultation.status).toBe("COMPLETED");

    // Verify complete_doctor_consultation RPC was dispatched
    const rpcCall = db.callLog.find((c) => c.operation === "rpc.complete_doctor_consultation");
    expect(rpcCall).toBeDefined();
    expect(rpcCall?.args[0]).toMatchObject({
      p_clinic_id: clinicId,
      p_appointment_id: appointmentId,
      p_assessment: "Hierarchy Verification Assessment",
    });
  });

  // 27. cancelAppointment executes atomically via cancel_appointment_atomic RPC in a single database transaction
  it("Test 27: cancelAppointment executes atomically via cancel_appointment_atomic RPC in a single database transaction", async () => {
    const db = createConsultationMock({
      role: "STAFF",
      appointmentStatus: "CHECKED_IN",
      queueStatus: "WAITING",
    });

    const cancelledAppt = await cancelAppointment(
      db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0],
      userId,
      clinicId,
      appointmentId,
      "Patient had an emergency"
    );

    // Verify appointment was updated to CANCELLED
    expect(cancelledAppt.status).toBe("CANCELLED");
    expect(cancelledAppt.notes).toContain("Patient had an emergency");

    // Verify atomic cancellation RPC was called once with appointment and reason
    const atomicCancelRpc = db.callLog.find(
      (c) => c.operation === "rpc.cancel_appointment_atomic"
    );
    expect(atomicCancelRpc).toBeDefined();
    expect(atomicCancelRpc?.args[0]).toEqual({
      p_clinic_id: clinicId,
      p_appointment_id: appointmentId,
      p_reason: "Patient had an emergency",
    });

    // Verify no separate non-atomic REST updates bypassed the single RPC transaction
    const directAppointmentUpdate = db.callLog.find(
      (c) => c.operation === "appointments.update"
    );
    expect(directAppointmentUpdate).toBeUndefined();

    const directQueueUpdate = db.callLog.find(
      (c) => c.operation === "queue_entries.update"
    );
    expect(directQueueUpdate).toBeUndefined();

    // Verify audit log has APPOINTMENT_CANCELLED
    const cancelAudit = db.insertedRows["audit_logs"]?.find(
      (log) => log.action === "APPOINTMENT_CANCELLED"
    );
    expect(cancelAudit).toBeDefined();
  });

  // 28. rescheduleAppointment executes atomically via reschedule_appointment_atomic RPC in a single database transaction
  it("Test 28: rescheduleAppointment executes atomically via reschedule_appointment_atomic RPC in a single database transaction", async () => {
    const db = createConsultationMock({
      role: "STAFF",
      appointmentStatus: "CHECKED_IN",
      queueStatus: "WAITING",
    });

    const rescheduledAppt = await rescheduleAppointment(
      db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0],
      userId,
      clinicId,
      appointmentId,
      "2026-11-06T11:00:00+05:30",
      "2026-11-06T11:30:00+05:30",
      "Moved to tomorrow morning"
    );

    // Verify appointment transitioned from CHECKED_IN to CONFIRMED
    expect(rescheduledAppt.status).toBe("CONFIRMED");
    expect(rescheduledAppt.notes).toContain("Moved to tomorrow morning");

    // Verify atomic reschedule RPC was called once
    const atomicRescheduleRpc = db.callLog.find(
      (c) => c.operation === "rpc.reschedule_appointment_atomic"
    );
    expect(atomicRescheduleRpc).toBeDefined();
    expect(atomicRescheduleRpc?.args[0]).toMatchObject({
      p_clinic_id: clinicId,
      p_appointment_id: appointmentId,
      p_new_start: "2026-11-06T11:00:00+05:30",
      p_new_end: "2026-11-06T11:30:00+05:30",
      p_resulting_status: "CONFIRMED",
    });

    // Verify separate multi-call updates were NOT made (handled atomically inside the RPC)
    const directQueueUpdate = db.callLog.find(
      (c) => c.operation === "queue_entries.update"
    );
    expect(directQueueUpdate).toBeUndefined();

    // Verify audit log contains APPOINTMENT_RESCHEDULED
    const rescheduleAudit = db.insertedRows["audit_logs"]?.find(
      (log) => log.action === "APPOINTMENT_RESCHEDULED"
    );
    expect(rescheduleAudit).toBeDefined();
  });

  // 29. Concurrent modification detection on queue entry assignment raises 40001 serialization failure
  it("Test 29: In complete_doctor_consultation, concurrent modification of doctor or date on queue entry fails with 40001", async () => {
    // When a queue entry's doctor or date drifts between unlocked read and locked row read,
    // the RPC raises SQLSTATE 40001 (serialization failure) rather than acquiring a second advisory lock out of order.
    const db = createConsultationMock({
      role: "DOCTOR",
      simulateRpcError: {
        code: "40001",
        message: "Concurrent modification detected on queue entry assignment. Please retry.",
      },
    });

    await expect(
      saveOrCompleteDoctorConsultation(db as unknown as Parameters<typeof saveOrCompleteDoctorConsultation>[0], userId, clinicId, {
        clinicId,
        appointmentId,
        assessment: "Drifted Doctor Check",
        finalize: true,
      })
    ).rejects.toThrow(/Concurrent modification detected on queue entry assignment/i);
  });
});
