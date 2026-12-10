import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { meteredAi } from "@/lib/ai.functions";
import {
  MAX_CONSULTATIONS, MAX_PATIENT_SEARCH, MAX_PRESCRIPTIONS, MAX_VITALS,
  SUMMARY_SYSTEM, buildSummaryInput, canRequestSummary, hasAnyHistory, parseSummary,
  type SummaryFacts, type SummaryPatient,
} from "@/lib/patient-summary";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Db = {
  from: (t: string) => unknown;
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
};

type SummaryQueryResult<T = Record<string, unknown>> = PromiseLike<{ data: T | null; error: unknown }>;
type SummaryQuery<T = Record<string, unknown>> = SummaryQueryResult<T[]> & {
  select: (cols: string) => SummaryQuery<T>;
  eq: (col: string, val: unknown) => SummaryQuery<T>;
  in: (col: string, vals: unknown[]) => SummaryQuery<T>;
  or: (filter: string) => SummaryQuery<T>;
  order: (col: string, opts?: { ascending?: boolean }) => SummaryQuery<T>;
  limit: (n: number) => SummaryQuery<T>;
  maybeSingle: () => SummaryQueryResult<T>;
};
type TypedDb = { from: <T = Record<string, unknown>>(table: string) => SummaryQuery<T> };

/** Verifies the caller is an active OWNER/DOCTOR/STAFF member of the clinic. Platform admins are refused. */
async function assertSummaryAccess(db: Db, userId: string, clinicId: string) {
  const tdb = db as unknown as TypedDb;
  const { data: profile, error } = await tdb.from<{ platform_role: string | null; status: string }>("profiles").select("platform_role, status").eq("id", userId).maybeSingle();
  if (error || !profile || profile.status !== "ACTIVE" || profile.platform_role === "PLATFORM_ADMIN") throw new Error("NOT_AUTHORISED");
  const { data: membership, error: mErr } = await tdb.from<{ role: string; status: string }>("clinic_members")
    .select("role, status").eq("clinic_id", clinicId).eq("user_id", userId).maybeSingle();
  if (mErr || !membership || membership.status !== "ACTIVE" || !canRequestSummary(membership.role)) throw new Error("NOT_AUTHORISED");
}

/** Patient search for the picker. RLS limits rows to clinics the caller may read; the clinic filter is still applied. */
export const listSummaryPatients = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: { clinicId: string; search: string }) => {
    if (!i || !uuid.test(i.clinicId) || typeof i.search !== "string" || i.search.length > MAX_PATIENT_SEARCH) throw new Error("INVALID_INPUT");
    return i;
  })
  .handler(async ({ data, context }) => {
    const db = context.supabase as unknown as Db;
    await assertSummaryAccess(db, context.userId, data.clinicId);
    let q = (context.supabase as unknown as TypedDb).from<{ id: string; patient_number: string; first_name: string | null; last_name: string | null }>("patients")
      .select("id, patient_number, first_name, last_name")
      .eq("clinic_id", data.clinicId).eq("status", "ACTIVE")
      .order("first_name").limit(20);
    const s = data.search.trim();
    if (s) q = q.or(`first_name.ilike.%${s.replace(/[%,.]/g, "")}%,last_name.ilike.%${s.replace(/[%,.]/g, "")}%,patient_number.ilike.%${s.replace(/[%,.]/g, "")}%`);
    const { data: rows, error } = await q;
    if (error) throw new Error("NOT_AUTHORISED");
    const patients: SummaryPatient[] = (rows ?? []).map((p) => ({
      id: p.id,
      patientNumber: p.patient_number,
      label: [p.first_name, p.last_name].filter(Boolean).join(" "),
    }));
    return { patients };
  });

/**
 * Gathers one patient's records through exact, permission-checked queries on the caller's RLS client.
 * Every query is scoped to the authorised clinic and the selected patient; an unreadable patient fails closed.
 * Clinical notes come from these exact consultation rows — the vector RAG stores have no patient-level scope,
 * so they are deliberately not used for clinical data.
 */
async function gatherFacts(db: Db, clinicId: string, patientId: string): Promise<SummaryFacts> {
  const tdb = db as unknown as TypedDb;
  type PatientFactRow = { patient_number: string; first_name: string; last_name: string; date_of_birth: string | null; gender: string | null; notes: string | null };
  type ConsFactRow = { created_at: string; status: string; chief_complaint: string | null; clinical_notes: string | null; assessment: string | null; follow_up_date: string | null };
  type VitalFactRow = { recorded_at: string; temperature: number | null; blood_pressure_systolic: number | null; blood_pressure_diastolic: number | null; heart_rate: number | null; respiratory_rate: number | null; oxygen_saturation: number | null; weight: number | null; height: number | null };
  type RxFactRow = { id: string; prescription_date: string; status: string; instructions: string | null };
  type RxItemFactRow = { prescription_id: string; medicine_name: string; dosage: string | null; frequency: string | null; duration: string | null; instructions: string | null };

  const { data: patient, error } = await tdb.from<PatientFactRow>("patients")
    .select("patient_number, first_name, last_name, date_of_birth, gender, notes")
    .eq("clinic_id", clinicId).eq("id", patientId).maybeSingle();
  if (error || !patient) throw new Error("NOT_AUTHORISED");

  const [cons, vits, rxs] = await Promise.all([
    tdb.from<ConsFactRow>("consultations")
      .select("created_at, status, chief_complaint, clinical_notes, assessment, follow_up_date")
      .eq("clinic_id", clinicId).eq("patient_id", patientId)
      .order("created_at", { ascending: false }).limit(MAX_CONSULTATIONS),
    tdb.from<VitalFactRow>("vitals")
      .select("recorded_at, temperature, blood_pressure_systolic, blood_pressure_diastolic, heart_rate, respiratory_rate, oxygen_saturation, weight, height")
      .eq("clinic_id", clinicId).eq("patient_id", patientId)
      .order("recorded_at", { ascending: false }).limit(MAX_VITALS),
    tdb.from<RxFactRow>("prescriptions")
      .select("id, prescription_date, status, instructions")
      .eq("clinic_id", clinicId).eq("patient_id", patientId)
      .order("prescription_date", { ascending: false }).limit(MAX_PRESCRIPTIONS),
  ]);
  if (cons.error || vits.error || rxs.error) throw new Error("NOT_AUTHORISED");

  const rxRows = rxs.data ?? [];
  let items: RxItemFactRow[] = [];
  if (rxRows.length) {
    const { data: itemRows, error: iErr } = await tdb.from<RxItemFactRow>("prescription_items")
      .select("prescription_id, medicine_name, dosage, frequency, duration, instructions")
      .in("prescription_id", rxRows.map((r) => r.id));
    if (iErr) throw new Error("NOT_AUTHORISED");
    items = itemRows ?? [];
  }

  return {
    patient: {
      patientNumber: patient.patient_number, firstName: patient.first_name, lastName: patient.last_name,
      dateOfBirth: patient.date_of_birth, gender: patient.gender, notes: patient.notes,
    },
    consultations: (cons.data ?? []).map((c) => ({
      date: c.created_at, status: c.status, chiefComplaint: c.chief_complaint,
      clinicalNotes: c.clinical_notes, assessment: c.assessment, followUpDate: c.follow_up_date,
    })),
    vitals: (vits.data ?? []).map((v) => ({
      recordedAt: v.recorded_at, temperatureC: v.temperature,
      bloodPressure: v.blood_pressure_systolic != null && v.blood_pressure_diastolic != null
        ? `${v.blood_pressure_systolic}/${v.blood_pressure_diastolic} mmHg` : null,
      heartRateBpm: v.heart_rate, respiratoryRatePerMin: v.respiratory_rate,
      oxygenSaturationPct: v.oxygen_saturation, weightKg: v.weight, heightCm: v.height,
    })),
    prescriptions: rxRows.map((r) => ({
      date: r.prescription_date, status: r.status, instructions: r.instructions,
      items: items.filter((i) => i.prescription_id === r.id).map((i) => ({
        medicine: i.medicine_name, dosage: i.dosage, frequency: i.frequency, duration: i.duration, instructions: i.instructions,
      })),
    })),
  };
}

/** Calls Google Gemini Interactions API server-side with strict JSON schema. */
async function generateSummary(input: string, signal: AbortSignal): Promise<string> {
  const apiKey = process.env["GEMINI_API_KEY"];
  if (!apiKey) throw new Error("AI_UNAVAILABLE");

  const candidateModels = ["gemini-3.8-flash", "gemini-3.5-flash"];
  let lastError: Error | null = null;

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const currentModel = candidateModels[mIdx]!;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal.throwIfAborted();
      let res: Response;
      try {
        res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            model: currentModel,
            input: [
              {
                type: "user_input",
                content: [{ type: "text", text: input }],
              },
            ],
            system_instruction: SUMMARY_SYSTEM,
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: {
                type: "object",
                properties: {
                  summary: { type: "string" },
                },
                required: ["summary"],
              },
            },
          }),
        });
      } catch (networkErr) {
        if (signal.aborted) throw networkErr;
        lastError = new Error("AI_UNAVAILABLE");
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, Math.min(attempt * 1000, 3000)));
          continue;
        }
        break; // try fallback model
      }

      if (res.ok) {
        const json = (await res.json()) as {
          status?: string;
          steps?: {
            type: string;
            content?: { type: string; text?: string }[];
          }[];
          error?: unknown;
        };

        if (json.error) {
          lastError = new Error("AI_UNAVAILABLE");
          break;
        }

        const modelOutputStep = json.steps?.find((s) => s.type === "model_output");
        const textContent = modelOutputStep?.content?.find((c) => c.type === "text" && c.text);
        const text = textContent?.text;

        if (!text || typeof text !== "string") {
          lastError = new Error("AI_UNAVAILABLE");
          break;
        }

        return parseSummary(text);
      }

      const isCapacityError = res.status === 503 || res.status === 429 || res.status === 500 || res.status === 504;
      if (isCapacityError) {
        lastError = new Error(res.status === 429 ? "AI_RATE_LIMITED" : "AI_UNAVAILABLE");
        if (attempt < maxAttempts) {
          const retryAfterSec = parseInt(res.headers.get("retry-after") || "", 10);
          const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 5000)
            : Math.min(attempt * 1000, 3000);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        break;
      }

      const errText = await res.text().catch(() => "");
      console.error(`patient summary non-retryable error on ${currentModel}`, res.status, errText);
      throw new Error("AI_UNAVAILABLE");
    }
  }

  throw lastError || new Error("AI_UNAVAILABLE");
}

export type SummaryResult =
  | { kind: "empty" }
  | { kind: "ok"; summary: string; generatedAt: string; counts: { consultations: number; vitals: number; prescriptions: number } };

/** One patient history summary. Runs through meteredAi: plan check + 1 credit, charged only on success. */
export const summarizePatientHistory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: { clinicId: string; patientId: string; requestId: string }) => {
    if (!i || !uuid.test(i.clinicId) || !uuid.test(i.patientId) || !uuid.test(i.requestId)) throw new Error("INVALID_INPUT");
    return i;
  })
  .handler(async ({ data, context }): Promise<SummaryResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = context.supabase as unknown as Db;
    const signal = getRequest().signal;
    await assertSummaryAccess(db, context.userId, data.clinicId);
    // Facts are gathered before reserving a credit: a patient with no history never consumes one.
    const facts = await gatherFacts(db, data.clinicId, data.patientId);
    if (!hasAnyHistory(facts)) return { kind: "empty" };
    return await meteredAi(context.supabase as never, supabaseAdmin as never, context.userId, data.clinicId, "patient-summary", data.requestId, async () => {
      const summary = await generateSummary(buildSummaryInput(facts), signal);
      signal.throwIfAborted();
      return {
        kind: "ok" as const,
        summary,
        generatedAt: new Date().toISOString(),
        counts: { consultations: facts.consultations.length, vitals: facts.vitals.length, prescriptions: facts.prescriptions.length },
      };
    });
  });
