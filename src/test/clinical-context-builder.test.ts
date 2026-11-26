import { describe, expect, it, vi } from "vitest";
import {
  buildPatientClinicalContext,
  buildClinicalCitations,
  calculateVitalTrends,
} from "@/lib/clinical-rag.server";
import { executeDoctorPatientRagSearch } from "@/lib/assistant.server";
import type { RagPassage } from "@/lib/rag";

const CLINIC_ID = "11111111-1111-1111-1111-111111111111";
const PATIENT_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const DOCTOR_USER_ID = "00000000-0000-0000-0000-000000000001";

const mockPatient = {
  id: PATIENT_ID,
  clinic_id: CLINIC_ID,
  first_name: "Maya",
  last_name: "Patel",
  patient_number: "PAT-00456",
  date_of_birth: "1990-05-15",
  gender: "Female",
  phone: "+91 91234 56789",
  notes: "Known allergy to penicillin; chronic migraine",
};

const mockConsultations = [
  {
    id: "c-101",
    clinic_id: CLINIC_ID,
    patient_id: PATIENT_ID,
    chief_complaint: "Severe throbbing unilateral headache",
    diagnosis: "Acute Migraine with Aura",
    assessment: "Neurological exam normal; photophobia noted",
    clinical_notes: "Prescribed Sumatriptan and recommended sleep hygiene",
    follow_up_date: "2026-11-25",
    created_at: "2026-11-10T14:30:00Z",
    status: "COMPLETED",
  },
  {
    id: "c-100",
    clinic_id: CLINIC_ID,
    patient_id: PATIENT_ID,
    chief_complaint: "Routine health checkup",
    diagnosis: "Healthy adult",
    assessment: "All baseline parameters within normal limits",
    clinical_notes: "Advised balanced diet and hydration",
    follow_up_date: null,
    created_at: "2026-08-05T09:15:00Z",
    status: "COMPLETED",
  },
];

const mockVitals = [
  {
    id: "v-201",
    clinic_id: CLINIC_ID,
    patient_id: PATIENT_ID,
    blood_pressure_systolic: 120,
    blood_pressure_diastolic: 78,
    heart_rate: 72,
    temperature: 98.6,
    respiratory_rate: 14,
    oxygen_saturation: 99,
    weight_kg: 58,
    height_cm: 165,
    recorded_at: "2026-11-10T14:15:00Z",
  },
  {
    id: "v-200",
    clinic_id: CLINIC_ID,
    patient_id: PATIENT_ID,
    blood_pressure_systolic: 135,
    blood_pressure_diastolic: 88,
    heart_rate: 84,
    temperature: 98.4,
    respiratory_rate: 16,
    oxygen_saturation: 97,
    weight_kg: 61,
    height_cm: 165,
    recorded_at: "2026-08-05T09:00:00Z",
  },
];

const mockPrescriptions = [
  {
    id: "rx-301",
    clinic_id: CLINIC_ID,
    patient_id: PATIENT_ID,
    status: "ACTIVE",
    prescription_date: "2026-11-10",
    created_at: "2026-11-10T14:45:00Z",
    instructions: "Take at headache onset",
    items: [
      {
        id: "item-301-a",
        medication_name: "Sumatriptan",
        dosage: "50mg",
        frequency: "AS_NEEDED",
        duration_days: 10,
        instructions: "Take with water at earliest sign of migraine",
      },
      {
        id: "item-301-b",
        medication_name: "Naproxen",
        dosage: "250mg",
        frequency: "1-0-1",
        duration_days: 5,
        instructions: "After meals",
      },
    ],
  },
];

const mockPassage: RagPassage = {
  chunkId: "chunk-guide-migraine",
  documentId: "doc-neurology-01",
  sourceKey: "guidelines/migraine-treatment",
  title: "Clinical Protocol: Acute Migraine Management",
  content: "Triptans are first-line therapy for moderate-to-severe migraine attacks in patients without cardiovascular contraindications.",
  similarity: 0.92,
  domain: "CLINIC",
};

function createMockDatabase(options?: {
  patient?: any;
  consultations?: any[];
  vitals?: any[];
  prescriptions?: any[];
}) {
  const patient = options?.patient !== undefined ? options.patient : mockPatient;
  const consultations = options?.consultations !== undefined ? options.consultations : mockConsultations;
  const vitals = options?.vitals !== undefined ? options.vitals : mockVitals;
  const prescriptions = options?.prescriptions !== undefined ? options.prescriptions : mockPrescriptions;

  const db = {
    rpc: vi.fn(async (fn: string) => {
      if (fn === "clinic_is_operational") return { data: true, error: null };
      if (fn === "clinic_ai_enabled") return { data: true, error: null };
      return { data: null, error: null };
    }),
    from: vi.fn((table: string) => {
      if (table === "patients") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((f1: string, v1: string) => ({
              eq: vi.fn((f2: string, v2: string) => ({
                maybeSingle: vi.fn(() => {
                  if (patient && patient.id === v1 && patient.clinic_id === v2) {
                    return Promise.resolve({ data: patient, error: null });
                  }
                  return Promise.resolve({ data: null, error: null });
                }),
              })),
            })),
          })),
        };
      }
      if (table === "consultations") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((f1: string, v1: string) => ({
              eq: vi.fn((f2: string, v2: string) => ({
                order: vi.fn(() => ({
                  limit: vi.fn(() => {
                    const filtered = (consultations ?? []).filter(
                      (c: any) => c.patient_id === v1 && c.clinic_id === v2,
                    );
                    return Promise.resolve({ data: filtered, error: null });
                  }),
                })),
              })),
            })),
          })),
        };
      }
      if (table === "vitals") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((f1: string, v1: string) => ({
              eq: vi.fn((f2: string, v2: string) => ({
                order: vi.fn(() => ({
                  limit: vi.fn(() => {
                    const filtered = (vitals ?? []).filter(
                      (v: any) => v.patient_id === v1 && v.clinic_id === v2,
                    );
                    return Promise.resolve({ data: filtered, error: null });
                  }),
                })),
              })),
            })),
          })),
        };
      }
      if (table === "prescriptions") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((f1: string, v1: string) => ({
              eq: vi.fn((f2: string, v2: string) => ({
                order: vi.fn(() => ({
                  limit: vi.fn(() => {
                    const filtered = (prescriptions ?? []).filter(
                      (p: any) => p.patient_id === v1 && p.clinic_id === v2,
                    );
                    return Promise.resolve({ data: filtered, error: null });
                  }),
                })),
              })),
            })),
          })),
        };
      }
      if (table === "clinic_members") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(() =>
                  Promise.resolve({
                    data: { role: "DOCTOR", status: "ACTIVE" },
                    error: null,
                  }),
                ),
              })),
            })),
          })),
        };
      }
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(() => Promise.resolve({ data: null, error: null })),
          })),
        })),
      };
    }),
  };

  return db;
}

describe("Sub-Stage 3.1: Multi-Source Patient Clinical Context Builder (clinical-rag.server.ts)", () => {
  describe("1. Chronological Assembly & Vital Trends", () => {
    it("assembles consultations, multi-reading vitals trends, and prescriptions with line items", async () => {
      const db = createMockDatabase();

      const result = await buildPatientClinicalContext(db as never, {
        clinicId: CLINIC_ID,
        patientId: PATIENT_ID,
      });

      // Demographic header checks
      expect(result.patientContext).toContain("Maya Patel (PAT-00456)");
      expect(result.patientContext).toContain("Female, DOB: 1990-05-15");
      expect(result.patientContext).toContain("Known allergy to penicillin; chronic migraine");

      // Consultations check
      expect(result.patientContext).toContain("Recent Consultations:");
      expect(result.patientContext).toContain("Severe throbbing unilateral headache");
      expect(result.patientContext).toContain("Acute Migraine with Aura");
      expect(result.patientContext).toContain("Routine health checkup");

      // Vitals check
      expect(result.patientContext).toContain("Recent Vitals:");
      expect(result.patientContext).toContain("BP: 120/78 mmHg");
      expect(result.patientContext).toContain("HR: 72 bpm");

      // Vital Trend check (comparing 120/78 vs 135/88)
      expect(result.vitalTrendsSummary).toContain("BP 120/78 vs prior 135/88 mmHg");
      expect(result.vitalTrendsSummary).toContain("-15/-10 mmHg, decreased");
      expect(result.vitalTrendsSummary).toContain("HR 72 vs prior 84 bpm (-12 bpm)");
      expect(result.vitalTrendsSummary).toContain("Weight 58 vs prior 61 kg (-3 kg)");
      expect(result.patientContext).toContain("Vital Sign Trends:");

      // Prescriptions check
      expect(result.patientContext).toContain("Recent Prescriptions:");
      expect(result.patientContext).toContain("Sumatriptan 50mg");
      expect(result.patientContext).toContain("Naproxen 250mg");

      // Metadata counts
      expect(result.timelineMetadata).toEqual({
        consultationsCount: 2,
        vitalsCount: 2,
        prescriptionsCount: 1,
        truncated: false,
        contextChars: result.patientContext.length,
      });
    });

    it("calculates single-reading baseline vital trend accurately", () => {
      const singleVital = [mockVitals[0]];
      const trend = calculateVitalTrends(singleVital);
      expect(trend).toContain("Baseline vitals (2026-11-10): BP 120/78 mmHg, HR 72 bpm, SpO2 99%, Temp 98.6°F, Weight 58 kg.");
    });
  });

  describe("2. Strict maxChars Budget Enforcement", () => {
    it("prioritizes recent prescriptions and vitals over older consultations when budget is constrained", async () => {
      const db = createMockDatabase();

      // Set a constrained budget that only fits demographics, prescriptions, and vitals
      const maxChars = 750;
      const result = await buildPatientClinicalContext(db as never, {
        clinicId: CLINIC_ID,
        patientId: PATIENT_ID,
        maxChars,
      });

      expect(result.patientContext.length).toBeLessThanOrEqual(maxChars);
      expect(result.timelineMetadata.truncated).toBe(true);
      expect(result.timelineMetadata.contextChars).toBe(result.patientContext.length);

      // Priority 1 (Demographics) and Priority 2 (Prescriptions) should be present
      expect(result.patientContext).toContain("Maya Patel");
      expect(result.patientContext).toContain("Sumatriptan");

      // Priority 4 (Older consultations) should be truncated cleanly at record boundary
      expect(result.timelineMetadata.consultationsCount).toBeLessThan(mockConsultations.length);
      // Verify no corrupted trailing lines or cut-off words
      expect(result.patientContext.endsWith("\n")).toBe(false);
    });
  });

  describe("3. Empty-History Edge Case", () => {
    it("handles a brand-new patient with zero consultations, vitals, or prescriptions safely", async () => {
      const db = createMockDatabase({
        consultations: [],
        vitals: [],
        prescriptions: [],
      });

      const result = await buildPatientClinicalContext(db as never, {
        clinicId: CLINIC_ID,
        patientId: PATIENT_ID,
      });

      expect(result.patientContext).toContain("Maya Patel (PAT-00456)");
      expect(result.patientContext).toContain(
        "No prior consultations, vitals, or prescriptions recorded for this patient.",
      );
      expect(result.vitalTrendsSummary).toBe("No vitals recorded.");
      expect(result.timelineMetadata).toEqual({
        consultationsCount: 0,
        vitalsCount: 0,
        prescriptionsCount: 0,
        truncated: false,
        contextChars: result.patientContext.length,
      });
      expect(result.citations).toEqual([]);
    });
  });

  describe("4. Structured Clinical Citation Generation", () => {
    it("generates accurate ClinicalCitation objects across CONSULTATION, VITALS, PRESCRIPTION, and KNOWLEDGE", () => {
      const citations = buildClinicalCitations({
        consultations: [mockConsultations[0]],
        vitals: [mockVitals[0]],
        prescriptions: [mockPrescriptions[0]],
        passages: [mockPassage],
      });

      expect(citations).toHaveLength(4);

      // 1. Consultation citation
      const consultCite = citations.find((c) => c.sourceType === "CONSULTATION");
      expect(consultCite).toBeDefined();
      expect(consultCite?.id).toBe("c-101");
      expect(consultCite?.label).toBe("Consultation (2026-11-10)");
      expect(consultCite?.recordedAt).toBe("2026-11-10T14:30:00Z");
      expect(consultCite?.summary).toContain("Acute Migraine with Aura");

      // 2. Vitals citation
      const vitalsCite = citations.find((c) => c.sourceType === "VITALS");
      expect(vitalsCite).toBeDefined();
      expect(vitalsCite?.id).toBe("v-201");
      expect(vitalsCite?.label).toBe("Vitals (2026-11-10)");
      expect(vitalsCite?.recordedAt).toBe("2026-11-10T14:15:00Z");
      expect(vitalsCite?.summary).toContain("BP: 120/78 mmHg, HR: 72 bpm");

      // 3. Prescription citation
      const rxCite = citations.find((c) => c.sourceType === "PRESCRIPTION");
      expect(rxCite).toBeDefined();
      expect(rxCite?.id).toBe("rx-301");
      expect(rxCite?.label).toBe("Prescription (2026-11-10)");
      expect(rxCite?.recordedAt).toBe("2026-11-10");
      expect(rxCite?.summary).toContain("Sumatriptan 50mg");

      // 4. Knowledge citation
      const kbCite = citations.find((c) => c.sourceType === "KNOWLEDGE");
      expect(kbCite).toBeDefined();
      expect(kbCite?.id).toBe("chunk-guide-migraine");
      expect(kbCite?.label).toBe("Clinical Protocol: Acute Migraine Management");
      expect(kbCite?.similarity).toBe(0.92);
      expect(kbCite?.sourceKey).toBe("guidelines/migraine-treatment");
      expect(kbCite?.summary).toContain("Triptans are first-line therapy");
    });
  });

  describe("5. End-to-End executeDoctorPatientRagSearch Integration", () => {
    it("returns synthesized answer, citations, and timelineMetadata through metered RAG", async () => {
      const userDb = createMockDatabase();
      const adminDb = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "ai_reserve_credit_as") return { data: { allowed: true }, error: null };
          if (fn === "ai_finish_credit_as") return { data: "SETTLED", error: null };
          return { data: null, error: null };
        }),
      };

      const searchMock = vi.fn(async (_db, opts) => (opts.domain === "CLINIC" ? [mockPassage] : []));
      const synthMock = vi.fn(async (q, ctx, passages) => {
        expect(ctx).toContain("Maya Patel");
        expect(ctx).toContain("Sumatriptan");
        expect(ctx).toContain("Acute Migraine with Aura");
        expect(ctx).toContain("BP 120/78 vs prior 135/88 mmHg");
        expect(passages).toHaveLength(1);
        return "### Migraine Clinical Assessment\n\nPatient shows clinical improvement on Sumatriptan with normalized blood pressure.";
      });

      const result = await executeDoctorPatientRagSearch(
        userDb as never,
        adminDb as never,
        DOCTOR_USER_ID,
        {
          clinicId: CLINIC_ID,
          patientId: PATIENT_ID,
          queryText: "Evaluate migraine response and blood pressure trend",
        },
        { search: searchMock, synthesize: synthMock },
      );

      // Verify answer and source passages
      expect(result.answer).toContain("Patient shows clinical improvement on Sumatriptan");
      expect(result.sources).toHaveLength(1);
      expect(result.sources[0]?.title).toBe("Clinical Protocol: Acute Migraine Management");

      // Verify patientContextSummary backwards compatibility
      expect(result.patientContextSummary).toEqual({
        patientName: "Maya Patel",
        patientNumber: "PAT-00456",
        consultationsCount: 2,
        vitalsCount: 2,
        prescriptionsCount: 1,
      });

      // Verify timelineMetadata
      expect(result.timelineMetadata).toEqual({
        consultationsCount: 2,
        vitalsCount: 2,
        prescriptionsCount: 1,
        truncated: false,
        contextChars: expect.any(Number),
      });

      // Verify citations are generated across patient records and knowledge passage
      expect(result.citations.length).toBeGreaterThanOrEqual(4);
      expect(result.citations.some((c) => c.sourceType === "CONSULTATION")).toBe(true);
      expect(result.citations.some((c) => c.sourceType === "VITALS")).toBe(true);
      expect(result.citations.some((c) => c.sourceType === "PRESCRIPTION")).toBe(true);
      expect(result.citations.some((c) => c.sourceType === "KNOWLEDGE")).toBe(true);
    });
  });
});
