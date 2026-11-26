import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  executeAdminRagSearch,
  executeDoctorPatientRagSearch,
  type AdminRagSearchInput,
  type AdminRagSearchOutput,
  type DoctorPatientRagOutput,
} from "@/lib/assistant.server";
import {
  AdminAiAssistant,
  GOVERNANCE_PRESET_PROMPTS,
} from "@/components/careflow/admin-ai-assistant";
import {
  DoctorAiAssistant,
  extractPrescriptionDrafts,
} from "@/components/careflow/doctor-ai-assistant";
import { DoctorConsultationWorkspace } from "@/components/careflow/doctor-consultation-workspace";
import type { RagPassage } from "@/lib/rag";

// ---------------------------------------------------------------------------
// Vitest Mocks & Setup
// ---------------------------------------------------------------------------

// Mock @tanstack/react-start
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: (fn: any) => fn,
  };
});

// Mock HTMLElement.prototype.scrollIntoView for JSDOM
window.HTMLElement.prototype.scrollIntoView = vi.fn();

// Mock sonner toast
const mockToast = {
  success: vi.fn(),
  error: vi.fn(),
};
vi.mock("sonner", () => ({
  toast: {
    success: (...args: any[]) => mockToast.success(...args),
    error: (...args: any[]) => mockToast.error(...args),
  },
}));

// Mock clinical context query for consultation workspace
const mockClinicalContext = {
  appointment: {
    id: "apt-1",
    clinic_id: "clinic-1",
    patient_id: "patient-1",
    doctor_profile_id: "doc-1",
    appointment_date: "2026-11-19",
    status: "CONFIRMED",
    reason: "Persistent dry cough",
  },
  patient: {
    id: "patient-1",
    clinic_id: "clinic-1",
    first_name: "Jane",
    last_name: "Doe",
    patient_number: "P-10492",
    gender: "Female",
    phone: "+1234567890",
  },
  doctor: {
    id: "doc-1",
    specialization: "General Physician",
    department: "Internal Medicine",
  },
  vitals: {
    id: "vitals-1",
    clinic_id: "clinic-1",
    patient_id: "patient-1",
    recorded_at: "2026-11-19T09:00:00Z",
    systolic_bp: 120,
    diastolic_bp: 80,
    heart_rate: 72,
    temperature: 98.6,
    respiratory_rate: 16,
    oxygen_saturation: 99,
    weight_kg: 65,
    height_cm: 170,
  },
  consultation: {
    id: "cons-1",
    clinic_id: "clinic-1",
    patient_id: "patient-1",
    status: "IN_PROGRESS",
    chief_complaint: "Cough and mild throat irritation",
    assessment: "Acute Bronchitis",
    clinical_notes: "Prior observation: lungs clear to auscultation.",
  },
  prescription: null,
  medications: [],
};

vi.mock("@/lib/clinical-queries", () => ({
  appointmentClinicalContextQuery: (clinicId: string, appointmentId: string) => ({
    queryKey: ["clinical-context", clinicId, appointmentId],
    queryFn: async () => mockClinicalContext,
  }),
}));

// Mock save/complete consultation mutation function
const mockSaveOrCompleteFn = vi.fn(async (_opts?: any) => ({
  consultation: { id: "cons-1", status: "DRAFT" },
  prescription: null,
  nextQueueEntry: null,
}));

vi.mock("@/lib/clinical.functions", () => ({
  saveOrCompleteConsultationFn: (arg?: any) => mockSaveOrCompleteFn(arg),
}));

// Mock server functions for React UI components invoking useServerFn
const mockDoctorPatientRagSearch = vi.fn();
const mockAdminRagSearch = vi.fn();

vi.mock("@/lib/assistant.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/assistant.server")>();
  return {
    ...actual,
    doctorPatientRagSearch: (...args: any[]) => mockDoctorPatientRagSearch(...args),
    adminRagSearch: (...args: any[]) => mockAdminRagSearch(...args),
  };
});

// ---------------------------------------------------------------------------
// Fixtures & Sample Constants
// ---------------------------------------------------------------------------

const SUPER_ADMIN_ID = "00000000-0000-0000-0000-000000000001";
const DOCTOR_USER_ID = "00000000-0000-0000-0000-000000000002";
const OWNER_USER_ID = "00000000-0000-0000-0000-000000000003";
const CLINIC_A = "11111111-1111-1111-1111-111111111111";
const CLINIC_B = "22222222-2222-2222-2222-222222222222";
const PATIENT_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const PATIENT_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"; // belongs to CLINIC_B

const sampleConfidentialPassages: RagPassage[] = [
  {
    chunkId: "chunk-conf-1",
    documentId: "doc-conf-1",
    sourceKey: "admin/subscription-mandates",
    title: "Subscription Mandate Lifecycle",
    content: "Trial mandates are authenticated via Razorpay webhook and record a 21-day trial.",
    similarity: 0.92,
    domain: "CONFIDENTIAL",
  },
  {
    chunkId: "chunk-conf-2",
    documentId: "doc-conf-2",
    sourceKey: "admin/clinic-actions",
    title: "Clinic Suspension Protocols",
    content: "Clinic suspension requires recording a reason and immediately deactivates operational flags.",
    similarity: 0.86,
    domain: "CONFIDENTIAL",
  },
];

const samplePatientClinicA = {
  id: PATIENT_A,
  clinic_id: CLINIC_A,
  first_name: "Aarav",
  last_name: "Sharma",
  patient_number: "PAT-00123",
  date_of_birth: "1988-04-12",
  gender: "Male",
  phone: "+91 98765 43210",
  notes: "Known mild asthma",
};

const sampleConsultations = [
  {
    id: "cons-1",
    clinic_id: CLINIC_A,
    patient_id: PATIENT_A,
    chief_complaint: "Persistent dry cough",
    diagnosis: "Acute Bronchitis",
    assessment: "Chest clear, minimal wheezing",
    clinical_notes: "Prescribed inhaler and rest",
    follow_up_date: "2026-11-20",
    created_at: "2026-11-01T10:00:00Z",
    status: "COMPLETED",
  },
];

const sampleVitals = [
  {
    id: "vitals-1",
    clinic_id: CLINIC_A,
    patient_id: PATIENT_A,
    blood_pressure_systolic: 122,
    blood_pressure_diastolic: 80,
    heart_rate: 76,
    temperature: 98.4,
    respiratory_rate: 16,
    oxygen_saturation: 99,
    weight_kg: 72,
    height_cm: 175,
    recorded_at: "2026-11-01T09:50:00Z",
  },
];

const samplePrescriptions = [
  {
    id: "rx-1",
    clinic_id: CLINIC_A,
    patient_id: PATIENT_A,
    status: "ACTIVE",
    created_at: "2026-11-01T10:15:00Z",
    items: [
      {
        id: "item-1",
        medication_name: "Salbutamol Inhaler",
        dosage: "100mcg",
        frequency: "AS_NEEDED",
        duration_days: 14,
        instructions: "2 puffs every 6 hours as needed",
      },
    ],
  },
];

const sampleClinicPassages: RagPassage[] = [
  {
    chunkId: "chunk-clinic-1",
    documentId: "doc-clinic-1",
    sourceKey: "guidelines/bronchitis",
    title: "Clinic Protocol: Adult Bronchitis",
    content: "First-line bronchodilator protocol for symptomatic relief.",
    similarity: 0.90,
    domain: "CLINIC",
  },
];

const sampleSharedPassages: RagPassage[] = [
  {
    chunkId: "chunk-shared-1",
    documentId: "doc-shared-1",
    sourceKey: "guidelines/who-respiratory",
    title: "WHO Respiratory Guidelines",
    content: "Supportive care and hydration for uncomplicated respiratory infections.",
    similarity: 0.85,
    domain: "SHAREABLE",
  },
];

// Helper to create mock database client for Super Admin RAG
function createAdminMockDb(profileData: { platform_role: string; status: string } | null, rpcImpl?: any) {
  const rpcCalls: { fn: string; args?: any }[] = [];
  const rpc = vi.fn(async (fn: string, args?: any) => {
    rpcCalls.push({ fn, args });
    if (rpcImpl) return rpcImpl(fn, args);
    return { data: [], error: null };
  });

  const db = {
    rpc,
    from: vi.fn((table: string) => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(() => Promise.resolve({ data: profileData, error: null })),
        })),
      })),
    })),
  };

  return { db, rpc, rpcCalls };
}

// Helper to create mock database client for Doctor RAG & Multi-Tenant RLS
function createDoctorMockDbs(options?: {
  membershipRole?: string;
  membershipStatus?: string;
  clinicOperational?: boolean;
  aiEnabled?: boolean;
  creditAllowed?: boolean;
  creditReason?: string;
  patientData?: any;
  consultations?: any[];
  vitals?: any[];
  prescriptions?: any[];
}) {
  const {
    membershipRole = "DOCTOR",
    membershipStatus = "ACTIVE",
    clinicOperational = true,
    aiEnabled = true,
    creditAllowed = true,
    creditReason,
    patientData = samplePatientClinicA,
    consultations = sampleConsultations,
    vitals = sampleVitals,
    prescriptions = samplePrescriptions,
  } = options ?? {};

  const userRpcCalls: { fn: string; args?: any }[] = [];
  const adminRpcCalls: { fn: string; args?: any }[] = [];

  const userRpc = vi.fn(async (fn: string, args?: any) => {
    userRpcCalls.push({ fn, args });
    if (fn === "clinic_is_operational") return { data: clinicOperational, error: null };
    if (fn === "clinic_ai_enabled") return { data: aiEnabled, error: null };
    if (fn === "rag_search_clinic") return { data: sampleClinicPassages, error: null };
    if (fn === "rag_search_shared") return { data: sampleSharedPassages, error: null };
    if (fn === "rag_search_confidential") return { data: [], error: null };
    return { data: [], error: null };
  });

  const adminRpc = vi.fn(async (fn: string, args?: any) => {
    adminRpcCalls.push({ fn, args });
    if (fn === "ai_reserve_credit_as") {
      return {
        data: creditAllowed
          ? { allowed: true }
          : { allowed: false, reason: creditReason || "LIMIT_REACHED" },
        error: null,
      };
    }
    if (fn === "ai_finish_credit_as") {
      return { data: "SETTLED", error: null };
    }
    return { data: null, error: null };
  });

  const tableSpies = {
    clinic_members: vi.fn(),
    patients: vi.fn(),
    consultations: vi.fn(),
    vitals: vi.fn(),
    prescriptions: vi.fn(),
  };

  const userDb = {
    rpc: userRpc,
    from: vi.fn((table: string) => {
      tableSpies[table as keyof typeof tableSpies]?.();
      if (table === "clinic_members") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(() =>
                  Promise.resolve({
                    data:
                      membershipRole && membershipStatus
                        ? { role: membershipRole, status: membershipStatus }
                        : null,
                    error: null,
                  })
                ),
              })),
            })),
          })),
        };
      }
      if (table === "patients") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((field1: string, val1: string) => ({
              eq: vi.fn((field2: string, val2: string) => ({
                maybeSingle: vi.fn(() => {
                  if (patientData && patientData.clinic_id === val2 && patientData.id === val1) {
                    return Promise.resolve({ data: patientData, error: null });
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
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(() => Promise.resolve({ data: consultations, error: null })),
                })),
              })),
            })),
          })),
        };
      }
      if (table === "vitals") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(() => Promise.resolve({ data: vitals, error: null })),
                })),
              })),
            })),
          })),
        };
      }
      if (table === "prescriptions") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(() => Promise.resolve({ data: prescriptions, error: null })),
                })),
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

  const adminDb = {
    rpc: adminRpc,
  };

  return { userDb, adminDb, userRpc, adminRpc, userRpcCalls, adminRpcCalls, tableSpies };
}

// ---------------------------------------------------------------------------
// Test Suite: Phase-2 End-to-End Integration & Regression Tests
// ---------------------------------------------------------------------------

describe("Phase-2 End-to-End Integration & Regression Test Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // Pillar 1 & 2: Super Admin RAG & Governance Chatbot (CONFIDENTIAL Domain, Unmetered)
  // =========================================================================
  describe("Pillars 1 & 2: Super Admin RAG & Governance Chatbot (CONFIDENTIAL Domain, Unmetered)", () => {
    it("Access Control Gate: non-admin callers (DOCTOR, OWNER, STAFF, PATIENT) fail closed with NOT_AUTHORISED and execute zero vector searches", async () => {
      const nonAdminRoles = ["DOCTOR", "OWNER", "STAFF", "PATIENT"];

      for (const role of nonAdminRoles) {
        const { db, rpc } = createAdminMockDb({ platform_role: role, status: "ACTIVE" });
        const searchMock = vi.fn();

        await expect(
          executeAdminRagSearch(
            db as never,
            "random-user-id",
            { queryText: "Platform verification policies" },
            { search: searchMock }
          )
        ).rejects.toThrow("NOT_AUTHORISED");

        expect(searchMock).not.toHaveBeenCalled();
        expect(rpc).not.toHaveBeenCalledWith("rag_search_confidential", expect.anything());
      }
    });

    it("Access Control Gate: SUSPENDED admin accounts fail closed with NOT_AUTHORISED and execute zero vector searches", async () => {
      const { db, rpc } = createAdminMockDb({ platform_role: "PLATFORM_ADMIN", status: "SUSPENDED" });
      const searchMock = vi.fn();

      await expect(
        executeAdminRagSearch(
          db as never,
          SUPER_ADMIN_ID,
          { queryText: "Suspended admin probe" },
          { search: searchMock }
        )
      ).rejects.toThrow("NOT_AUTHORISED");

      expect(searchMock).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalledWith("rag_search_confidential", expect.anything());
    });

    it("Unmetered Confidential Retrieval: active PLATFORM_ADMIN queries CONFIDENTIAL docs and never triggers clinic credit checks or reservations", async () => {
      const { db, rpc, rpcCalls } = createAdminMockDb({
        platform_role: "PLATFORM_ADMIN",
        status: "ACTIVE",
      });

      const searchMock = vi.fn(async () => sampleConfidentialPassages);
      const synthMock = vi.fn(async () => "Authoritative markdown response grounded strictly in confidential governance.");

      const result = await executeAdminRagSearch(
        db as never,
        SUPER_ADMIN_ID,
        { queryText: "How are 21-day trial mandates enforced?" },
        { search: searchMock, synthesize: synthMock }
      );

      // Verify domain and payload
      expect(result.domain).toBe("CONFIDENTIAL");
      expect(result.answer).toContain("Authoritative markdown response");
      expect(result.sources).toHaveLength(2);
      expect(result.sources[0]?.domain).toBe("CONFIDENTIAL");

      // Verify search was invoked on CONFIDENTIAL domain
      expect(searchMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ domain: "CONFIDENTIAL" })
      );

      // Strict Unmetered Guarantee: never touches clinic credits
      expect(rpc).not.toHaveBeenCalledWith("clinic_ai_enabled", expect.anything());
      expect(rpc).not.toHaveBeenCalledWith("ai_reserve_credit_as", expect.anything());
      expect(rpc).not.toHaveBeenCalledWith("ai_finish_credit_as", expect.anything());
      expect(rpcCalls.some((c) => c.fn.includes("credit"))).toBe(false);
    });

    it("Admin UI Integration Check: AdminAiAssistant renders governance presets and displays CONFIDENTIAL citations cleanly upon query completion", async () => {
      const mockSearch = vi.fn(async ({ data }: { data: AdminRagSearchInput }): Promise<AdminRagSearchOutput> => {
        return {
          answer: "Clinic verification requires municipal license and 6-month reverification adherence.",
          sources: sampleConfidentialPassages,
          domain: "CONFIDENTIAL",
        };
      });

      render(
        React.createElement(AdminAiAssistant, {
          open: true,
          onOpenChange: vi.fn(),
          searchFn: mockSearch,
        })
      );

      // Verify header, badges, and all preset quick-prompts
      expect(screen.getByText("Platform Governance Co-Pilot")).toBeDefined();
      expect(screen.getByText("CONFIDENTIAL")).toBeDefined();
      expect(screen.getByText("Unmetered")).toBeDefined();

      for (const prompt of GOVERNANCE_PRESET_PROMPTS) {
        expect(screen.getByText(prompt)).toBeDefined();
      }

      // Click a quick prompt chip
      const targetPrompt = GOVERNANCE_PRESET_PROMPTS[0]!;
      fireEvent.click(screen.getByText(targetPrompt));

      await waitFor(() => {
        expect(mockSearch).toHaveBeenCalledWith({
          data: expect.objectContaining({
            queryText: targetPrompt,
            matchCount: 5,
          }),
        });
      });

      // Verify synthesized answer and policy citations are rendered
      await waitFor(() => {
        expect(
          screen.getByText("Clinic verification requires municipal license and 6-month reverification adherence.")
        ).toBeDefined();
        expect(screen.getByText(/Policy Citations \(2\)/i)).toBeDefined();
        expect(screen.getByText("Subscription Mandate Lifecycle")).toBeDefined();
        expect(screen.getByText("Clinic Suspension Protocols")).toBeDefined();
      });
    });
  });

  // =========================================================================
  // Pillar 3: Doctor Workspace Dynamic RAG & Multi-Tenant RLS Isolation
  // =========================================================================
  describe("Pillar 3: Doctor Workspace Dynamic RAG & Multi-Tenant RLS Isolation", () => {
    const defaultSearchMock = vi.fn(async (_db: any, opts: any) => {
      return opts.domain === "CLINIC" ? sampleClinicPassages : sampleSharedPassages;
    });

    it("Longitudinal Multi-Source Synthesis: authorized DOCTOR queries patient and receives synthesized insights with structured citations", async () => {
      const { userDb, adminDb } = createDoctorMockDbs({
        membershipRole: "DOCTOR",
        membershipStatus: "ACTIVE",
      });

      const synthMock = vi.fn(async () => "Patient shows recovering acute bronchitis with stable vitals.");

      const result = await executeDoctorPatientRagSearch(
        userDb as never,
        adminDb as never,
        DOCTOR_USER_ID,
        {
          clinicId: CLINIC_A,
          patientId: PATIENT_A,
          queryText: "Summarize recent respiratory symptoms and prescribed inhaler",
        },
        { search: defaultSearchMock, synthesize: synthMock }
      );

      // Verify synthesized answer and patient summary
      expect(result.answer).toBe("Patient shows recovering acute bronchitis with stable vitals.");
      expect(result.patientContextSummary).toEqual({
        patientName: "Aarav Sharma",
        patientNumber: "PAT-00123",
        consultationsCount: 1,
        vitalsCount: 1,
        prescriptionsCount: 1,
      });

      // Verify structured clinical citation badges
      const citationTypes = result.citations.map((c) => c.sourceType);
      expect(citationTypes).toContain("CONSULTATION");
      expect(citationTypes).toContain("VITALS");
      expect(citationTypes).toContain("PRESCRIPTION");
      expect(citationTypes).toContain("KNOWLEDGE");

      // Verify timeline metadata
      expect(result.timelineMetadata).toEqual(
        expect.objectContaining({
          consultationsCount: 1,
          vitalsCount: 1,
          prescriptionsCount: 1,
          truncated: false,
        })
      );
    });

    it("Permits verified OWNER role to access clinical RAG on active patient", async () => {
      const { userDb, adminDb } = createDoctorMockDbs({
        membershipRole: "OWNER",
        membershipStatus: "ACTIVE",
      });

      const synthMock = vi.fn(async () => "Owner-authorized clinical summary.");

      const result = await executeDoctorPatientRagSearch(
        userDb as never,
        adminDb as never,
        OWNER_USER_ID,
        {
          clinicId: CLINIC_A,
          patientId: PATIENT_A,
          queryText: "Clinical assessment",
        },
        { search: defaultSearchMock, synthesize: synthMock }
      );

      expect(result.answer).toBe("Owner-authorized clinical summary.");
    });

    it("Cross-Tenant RLS Isolation: Doctor from Clinic A querying patient belonging to Clinic B fails closed with NOT_AUTHORISED with zero clinical reads, zero vector searches, and zero credit reservations", async () => {
      const { userDb, adminDb, adminRpc, userRpc, tableSpies } = createDoctorMockDbs({
        patientData: null, // Patient PATIENT_B does not belong to Clinic A
      });

      await expect(
        executeDoctorPatientRagSearch(
          userDb as never,
          adminDb as never,
          DOCTOR_USER_ID,
          {
            clinicId: CLINIC_A,
            patientId: PATIENT_B,
            queryText: "Cross tenant clinical exfiltration attempt",
          }
        )
      ).rejects.toThrow("NOT_AUTHORISED");

      // Zero clinical table reads executed
      expect(tableSpies.consultations).not.toHaveBeenCalled();
      expect(tableSpies.vitals).not.toHaveBeenCalled();
      expect(tableSpies.prescriptions).not.toHaveBeenCalled();

      // Zero vector search RPCs executed
      expect(userRpc).not.toHaveBeenCalledWith("rag_search_clinic", expect.anything());
      expect(userRpc).not.toHaveBeenCalledWith("rag_search_shared", expect.anything());

      // Zero AI credit reservation attempted
      expect(adminRpc).not.toHaveBeenCalledWith("ai_reserve_credit_as", expect.anything());
    });

    it("Domain Isolation: Doctor RAG queries CLINIC and SHAREABLE domains but NEVER invokes rag_search_confidential", async () => {
      const { userDb, adminDb, userRpc } = createDoctorMockDbs();
      const domainSearchMock = vi.fn(async (_db: any, opts: any) => {
        if (opts.domain === "CONFIDENTIAL") {
          throw new Error("SECURITY_BREACH: CONFIDENTIAL searched");
        }
        return opts.domain === "CLINIC" ? sampleClinicPassages : sampleSharedPassages;
      });

      await executeDoctorPatientRagSearch(
        userDb as never,
        adminDb as never,
        DOCTOR_USER_ID,
        {
          clinicId: CLINIC_A,
          patientId: PATIENT_A,
          queryText: "Respiratory treatment protocols",
        },
        {
          search: domainSearchMock,
          synthesize: vi.fn(async () => "Domain isolation verified."),
        }
      );

      // Verify Doctor searches CLINIC and SHAREABLE
      expect(domainSearchMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ domain: "CLINIC", clinicId: CLINIC_A })
      );
      expect(domainSearchMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ domain: "SHAREABLE" })
      );

      // Verify CONFIDENTIAL search is strictly NEVER called
      expect(domainSearchMock).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ domain: "CONFIDENTIAL" })
      );
      expect(userRpc).not.toHaveBeenCalledWith("rag_search_confidential", expect.anything());
    });
  });

  // =========================================================================
  // AI Credit Metering Lifecycle & Failure Refund Guarantee
  // =========================================================================
  describe("AI Credit Metering Lifecycle & Failure Refund Guarantee", () => {
    const defaultSearchMock = vi.fn(async (_db: any, opts: any) => {
      return opts.domain === "CLINIC" ? sampleClinicPassages : sampleSharedPassages;
    });

    it("Settlement on Success: invokes ai_reserve_credit_as before synthesis and settles via ai_finish_credit_as with p_success: true", async () => {
      const { userDb, adminDb, adminRpc } = createDoctorMockDbs();

      await executeDoctorPatientRagSearch(
        userDb as never,
        adminDb as never,
        DOCTOR_USER_ID,
        {
          clinicId: CLINIC_A,
          patientId: PATIENT_A,
          queryText: "Successful query",
        },
        {
          search: defaultSearchMock,
          synthesize: vi.fn(async () => "Success answer"),
        }
      );

      // Verify credit reservation was initiated
      expect(adminRpc).toHaveBeenCalledWith(
        "ai_reserve_credit_as",
        expect.objectContaining({
          p_clinic: CLINIC_A,
          p_user: DOCTOR_USER_ID,
          p_feature: "doctor_patient_rag",
        })
      );

      // Verify credit was settled as successful
      expect(adminRpc).toHaveBeenCalledWith(
        "ai_finish_credit_as",
        expect.objectContaining({
          p_user: DOCTOR_USER_ID,
          p_success: true,
        })
      );
    });

    it("Quota Exhaustion Rejection: when ai_reserve_credit_as returns allowed: false (LIMIT_REACHED), fails closed with AI_LIMIT_REACHED without invoking Gemini synthesis", async () => {
      const { userDb, adminDb, adminRpc } = createDoctorMockDbs({
        creditAllowed: false,
        creditReason: "LIMIT_REACHED",
      });

      const synthMock = vi.fn(async () => "Should never be called");

      await expect(
        executeDoctorPatientRagSearch(
          userDb as never,
          adminDb as never,
          DOCTOR_USER_ID,
          {
            clinicId: CLINIC_A,
            patientId: PATIENT_A,
            queryText: "Quota check",
          },
          { search: defaultSearchMock, synthesize: synthMock }
        )
      ).rejects.toThrow("AI_LIMIT_REACHED");

      // Verify Gemini synthesis was never invoked
      expect(synthMock).not.toHaveBeenCalled();

      // Verify settlement was never called since reservation failed
      expect(adminRpc).not.toHaveBeenCalledWith("ai_finish_credit_as", expect.anything());
    });

    it("Refund on AI/Network Failure: when Gemini synthesis throws an error after reservation, ai_finish_credit_as is called with p_success: false", async () => {
      const { userDb, adminDb, adminRpc } = createDoctorMockDbs();

      const failingSynth = vi.fn(async () => {
        throw new Error("AI_RATE_LIMITED");
      });

      await expect(
        executeDoctorPatientRagSearch(
          userDb as never,
          adminDb as never,
          DOCTOR_USER_ID,
          {
            clinicId: CLINIC_A,
            patientId: PATIENT_A,
            queryText: "Failure refund check",
          },
          {
            search: defaultSearchMock,
            synthesize: failingSynth,
          }
        )
      ).rejects.toThrow("AI_RATE_LIMITED");

      // Verify reservation was created
      expect(adminRpc).toHaveBeenCalledWith(
        "ai_reserve_credit_as",
        expect.objectContaining({ p_clinic: CLINIC_A, p_user: DOCTOR_USER_ID })
      );

      // Verify settlement refunded the credit (p_success: false)
      expect(adminRpc).toHaveBeenCalledWith(
        "ai_finish_credit_as",
        expect.objectContaining({
          p_user: DOCTOR_USER_ID,
          p_success: false,
        })
      );
    });
  });

  // =========================================================================
  // Pillar 4: Doctor Chatbot & Human-in-the-Loop (HITL) Non-Mutation Contract
  // =========================================================================
  describe("Pillar 4: Doctor Chatbot & Human-in-the-Loop (HITL) Non-Mutation Contract", () => {
    it("End-to-End Consultation Workspace Flow: opening AI co-pilot, receiving response, inserting notes, and applying Rx drafts strictly executes ZERO save mutations until explicit Save Draft is clicked", async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const aiAnswer = `
Assessment & Clinical Impression:
Patient exhibits mild acute bronchitis without signs of distress.

Recommended Prescription:
- Azithromycin 500mg — 1-0-1 for 3 days after meal
- Paracetamol 650mg — 1-0-1 for 5 days
      `;

      // Mock the server function called by DoctorAiAssistant inside DoctorConsultationWorkspace
      mockDoctorPatientRagSearch.mockResolvedValueOnce({
        answer: aiAnswer,
        sources: [],
        patientContextSummary: {
          patientName: "Jane Doe",
          patientNumber: "P-10492",
          consultationsCount: 1,
          vitalsCount: 1,
          prescriptionsCount: 0,
        },
        citations: [],
        timelineMetadata: {
          consultationsCount: 1,
          vitalsCount: 1,
          prescriptionsCount: 0,
          truncated: false,
          contextChars: 500,
        },
      } as DoctorPatientRagOutput);

      render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(DoctorConsultationWorkspace, {
            clinicId: "clinic-1",
            appointmentId: "apt-1",
          })
        )
      );

      // Verify patient encounter workspace rendered
      await waitFor(() => {
        expect(screen.getByText("Jane Doe")).toBeDefined();
        expect(screen.getByRole("button", { name: /clinical ai co-pilot/i })).toBeDefined();
      });

      // Strict Non-Mutation Check #1: Zero server mutations initially
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Open Clinical AI Co-Pilot drawer
      fireEvent.click(screen.getByRole("button", { name: /clinical ai co-pilot/i }));

      // Wait for AI Co-Pilot drawer to open
      await waitFor(() => {
        expect(screen.getAllByText("Clinical Encounter Co-Pilot").length).toBeGreaterThan(0);
      });

      // Strict Non-Mutation Check #2: Opening drawer executes zero server mutations
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Trigger a preset clinical query in drawer
      const presetButton = screen.getByText("Draft clinical assessment & follow-up plan based on recent visits");
      fireEvent.click(presetButton);

      // Wait for AI response and HITL action buttons
      await waitFor(() => {
        expect(screen.getByText("Insert into Clinical Notes")).toBeDefined();
        expect(screen.getByText("Apply Prescription Draft (2)")).toBeDefined();
      });

      // Strict Non-Mutation Check #3: Merely receiving AI response executes zero server mutations
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Click "Insert into Clinical Notes"
      fireEvent.click(screen.getByText("Insert into Clinical Notes"));

      // Verify button changes to confirmation badge and toast is emitted
      await waitFor(() => {
        expect(screen.getByText("Inserted into Notes")).toBeDefined();
      });
      expect(mockToast.success).toHaveBeenCalledWith(
        expect.stringContaining("Inserted AI draft into clinical notes")
      );

      // Verify clinical notes textarea now contains the inserted text
      const notesArea = screen.getByLabelText(
        /Clinical Advice, Physical Findings & Examination Notes/i
      ) as HTMLTextAreaElement;
      expect(notesArea.value).toContain("Patient exhibits mild acute bronchitis");

      // Strict Non-Mutation Check #4: Inserting clinical notes executes zero server mutations
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Click "Apply Prescription Draft (2)"
      fireEvent.click(screen.getByText("Apply Prescription Draft (2)"));

      // Verify button changes to confirmation badge and toast is emitted
      await waitFor(() => {
        expect(screen.getByText("Applied to Rx Draft")).toBeDefined();
      });
      expect(mockToast.success).toHaveBeenCalledWith(
        expect.stringContaining("Applied AI prescription draft")
      );

      // Verify medications table now reflects the applied medications
      expect(screen.getByText("Azithromycin")).toBeDefined();
      expect(screen.getByText("Paracetamol")).toBeDefined();

      // Strict Non-Mutation Check #5: Applying prescription draft executes zero server mutations
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Close the co-pilot drawer and verify form state before explicit Save Draft
      fireEvent.click(screen.getByRole("button", { name: "Close" }));

      // Explicit Save: Only when doctor explicitly clicks "Save Draft" does the mutation fire
      const saveDraftButtons = await screen.findAllByRole("button", { name: /save draft/i });
      expect(saveDraftButtons.length).toBeGreaterThan(0);
      fireEvent.click(saveDraftButtons[0]!);

      await waitFor(() => {
        expect(mockSaveOrCompleteFn).toHaveBeenCalledTimes(1);
        expect(mockSaveOrCompleteFn).toHaveBeenCalledWith({
          data: expect.objectContaining({
            clinicId: "clinic-1",
            appointmentId: "apt-1",
            finalize: false,
            clinical_notes: expect.stringContaining("Patient exhibits mild acute bronchitis"),
            medications: expect.arrayContaining([
              expect.objectContaining({ name: "Azithromycin", dosage: "500mg" }),
              expect.objectContaining({ name: "Paracetamol", dosage: "650mg" }),
            ]),
          }),
        });
      });
    });

    it("Cross-Patient Isolation & State Reset: switching patientId resets conversation state so clinical context never leaks across patients", async () => {
      const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => ({
        answer: "Clinical findings for Patient One.",
        sources: [],
        patientContextSummary: {
          patientName: "Patient One",
          patientNumber: "P-001",
          consultationsCount: 1,
          vitalsCount: 1,
          prescriptionsCount: 0,
        },
        citations: [],
        timelineMetadata: {
          consultationsCount: 1,
          vitalsCount: 1,
          prescriptionsCount: 0,
          truncated: false,
          contextChars: 100,
        },
      }));

      const { rerender } = render(
        React.createElement(DoctorAiAssistant, {
          clinicId: "clinic-1",
          patientId: "patient-1",
          patientName: "Patient One",
          patientNumber: "P-001",
          open: true,
          onOpenChange: vi.fn(),
          searchFn: mockSearch,
        })
      );

      // Trigger a preset query for Patient 1
      fireEvent.click(
        screen.getByText("Draft clinical assessment & follow-up plan based on recent visits")
      );

      // Wait for Patient 1 answer to appear in thread
      await waitFor(() => {
        expect(screen.getByText("Clinical findings for Patient One.")).toBeDefined();
      });

      // Switch patient to Patient 2
      rerender(
        React.createElement(DoctorAiAssistant, {
          clinicId: "clinic-1",
          patientId: "patient-2",
          patientName: "Patient Two",
          patientNumber: "P-002",
          open: true,
          onOpenChange: vi.fn(),
          searchFn: mockSearch,
        })
      );

      // Verify Patient 1's conversation text is completely cleared from DOM
      await waitFor(() => {
        expect(screen.queryByText("Clinical findings for Patient One.")).toBeNull();
      });

      // Verify drawer now shows Patient 2 identity and resets to fresh welcome state
      expect(screen.getByText("Patient Two")).toBeDefined();
      expect(screen.getByText(/P-002/)).toBeDefined();
      expect(screen.getByText("Clinical Quick-Prompt Shortcuts")).toBeDefined();
    });

    it("extractPrescriptionDrafts utility reliably extracts structured items from markdown text", () => {
      const text = `
Clinical Recommendations:
- Amoxicillin 500mg — 1-0-1 for 7 days (Take after meals)
- Cetirizine 10mg — 0-0-1 for 5 days
- Cough Syrup 10ml — Thrice daily for 3 days
      `;

      const drafts = extractPrescriptionDrafts(text);
      expect(drafts).toHaveLength(3);
      expect(drafts[0]).toEqual(
        expect.objectContaining({
          medicationName: "Amoxicillin",
          dosage: "500mg",
          frequency: "1-0-1",
          duration: "7 days",
          mealTiming: "AFTER_MEAL",
        })
      );
      expect(drafts[1]).toEqual(
        expect.objectContaining({
          medicationName: "Cetirizine",
          dosage: "10mg",
          frequency: "0-0-1",
          duration: "5 days",
        })
      );
      expect(drafts[2]).toEqual(
        expect.objectContaining({
          medicationName: "Cough Syrup",
          dosage: "10ml",
        })
      );
    });
  });
});
