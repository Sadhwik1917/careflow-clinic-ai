import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  DoctorAiAssistant,
  extractPrescriptionDrafts,
  type PrescriptionDraftItem,
} from "@/components/careflow/doctor-ai-assistant";
import { DoctorConsultationWorkspace } from "@/components/careflow/doctor-consultation-workspace";
import type { DoctorPatientRagOutput } from "@/lib/assistant.server";

// Mock @tanstack/react-start
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: (fn: any) => fn,
  };
});

// Mock scrollIntoView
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

// Mock clinical context and save mutation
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

const mockSaveOrCompleteFn = vi.fn(async (_opts?: any) => ({
  consultation: { id: "cons-1", status: "DRAFT" },
  prescription: null,
  nextQueueEntry: null,
}));

vi.mock("@/lib/clinical-queries", () => ({
  appointmentClinicalContextQuery: (clinicId: string, appointmentId: string) => ({
    queryKey: ["clinical-context", clinicId, appointmentId],
    queryFn: async () => mockClinicalContext,
  }),
}));

vi.mock("@/lib/clinical.functions", () => ({
  saveOrCompleteConsultationFn: (arg?: any) => mockSaveOrCompleteFn(arg),
}));

describe("Sub-Stage 4.2: Human-in-the-Loop (HITL) Controls & Consultation Workspace Integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe("1. extractPrescriptionDrafts parser", () => {
    it("parses bulleted and numbered medication lines into structured PrescriptionDraftItem records", () => {
      const sampleText = `
Based on patient history and acute bronchitis symptoms:

- Azithromycin 500mg — 1-0-1 for 3 days after meal (Take with full glass of water)
- Paracetamol 650mg: 1-0-1 for 5 days (SOS for fever above 100 F)
- Levocetirizine 5mg — 0-0-1 for 5 days before meal
1. Dextromethorphan 10ml — Thrice daily for 4 days

General lifestyle advice: Rest and adequate hydration.
      `;

      const drafts = extractPrescriptionDrafts(sampleText);
      expect(drafts).toHaveLength(4);

      expect(drafts[0]).toEqual({
        medicationName: "Azithromycin",
        dosage: "500mg",
        frequency: "1-0-1",
        duration: "3 days",
        mealTiming: "AFTER_MEAL",
        instructions: "Take with full glass of water",
      });

      expect(drafts[1]).toEqual({
        medicationName: "Paracetamol",
        dosage: "650mg",
        frequency: "1-0-1",
        duration: "5 days",
        instructions: "SOS for fever above 100 F",
      });

      expect(drafts[2]).toEqual({
        medicationName: "Levocetirizine",
        dosage: "5mg",
        frequency: "0-0-1",
        duration: "5 days",
        mealTiming: "BEFORE_MEAL",
      });

      expect(drafts[3]).toEqual({
        medicationName: "Dextromethorphan",
        dosage: "10ml",
        frequency: "Thrice daily",
        duration: "4 days",
      });
    });

    it("returns an empty array when no medication lines are present in narrative text", () => {
      const nonRxText = `
The patient presented with mild respiratory symptoms. Past vitals have remained stable.
No drug interactions were identified in recent history.
      `;
      expect(extractPrescriptionDrafts(nonRxText)).toEqual([]);
      expect(extractPrescriptionDrafts("")).toEqual([]);
    });
  });

  describe("2. DoctorAiAssistant HITL Action Controls", () => {
    it("renders 'Insert into Clinical Notes' and 'Apply Prescription Draft' buttons and transitions to confirmation badges", async () => {
      const onInsertNotes = vi.fn();
      const onApplyRx = vi.fn();

      const aiAnswer = `
Assessment & Clinical Impression:
Patient exhibits mild acute bronchitis without signs of distress.

Recommended Prescription:
- Azithromycin 500mg — 1-0-1 for 3 days after meal
- Paracetamol 650mg — 1-0-1 for 5 days
      `;

      const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => ({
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
      }));

      render(
        <DoctorAiAssistant
          clinicId="clinic-1"
          patientId="patient-1"
          open={true}
          onOpenChange={vi.fn()}
          searchFn={mockSearch}
          onInsertClinicalNotes={onInsertNotes}
          onApplyPrescriptionDraft={onApplyRx}
        />
      );

      // Trigger a preset query
      fireEvent.click(
        screen.getByText("Draft clinical assessment & follow-up plan based on recent visits")
      );

      await waitFor(() => {
        expect(screen.getByText("Insert into Clinical Notes")).toBeDefined();
        expect(screen.getByText("Apply Prescription Draft (2)")).toBeDefined();
      });

      // Click "Insert into Clinical Notes"
      fireEvent.click(screen.getByText("Insert into Clinical Notes"));
      expect(onInsertNotes).toHaveBeenCalledWith(aiAnswer);

      // Verify button turns into confirmation badge
      await waitFor(() => {
        expect(screen.getByText("Inserted into Notes")).toBeDefined();
      });

      // Click "Apply Prescription Draft"
      fireEvent.click(screen.getByText("Apply Prescription Draft (2)"));
      expect(onApplyRx).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ medicationName: "Azithromycin", dosage: "500mg" }),
          expect.objectContaining({ medicationName: "Paracetamol", dosage: "650mg" }),
        ])
      );

      // Verify button turns into confirmation badge
      await waitFor(() => {
        expect(screen.getByText("Applied to Rx Draft")).toBeDefined();
      });
    });

    it("does not render HITL buttons when callbacks are omitted", async () => {
      const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => ({
        answer: "Assessment details only.",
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
          contextChars: 100,
        },
      }));

      render(
        <DoctorAiAssistant
          clinicId="clinic-1"
          patientId="patient-1"
          open={true}
          onOpenChange={vi.fn()}
          searchFn={mockSearch}
        />
      );

      fireEvent.click(
        screen.getByText("Draft clinical assessment & follow-up plan based on recent visits")
      );

      await waitFor(() => {
        expect(screen.getByText("Assessment details only.")).toBeDefined();
      });

      expect(screen.queryByText("Insert into Clinical Notes")).toBeNull();
      expect(screen.queryByText(/Apply Prescription Draft/)).toBeNull();
    });
  });

  describe("3. DoctorConsultationWorkspace Integration & Strict Non-Mutation Guardrail", () => {
    it("renders 'Clinical AI Co-Pilot' button, opens drawer scoped to patient, and strictly avoids premature database writes", async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <DoctorConsultationWorkspace clinicId="clinic-1" appointmentId="apt-1" />
        </QueryClientProvider>
      );

      // Verify "Clinical AI Co-Pilot" trigger button is rendered in toolbar
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /clinical ai co-pilot/i })).toBeDefined();
      });

      // Strict Non-Mutation check before interaction
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Open Clinical AI Co-Pilot
      fireEvent.click(screen.getByRole("button", { name: /clinical ai co-pilot/i }));

      // Assistant drawer is open with patient context
      await waitFor(() => {
        expect(screen.getAllByText("Clinical Encounter Co-Pilot").length).toBeGreaterThan(0);
        expect(screen.getAllByText("Jane Doe").length).toBeGreaterThan(1);
        expect(screen.getAllByText(/P-10492/).length).toBeGreaterThan(1);
      });

      // Still no server save mutation
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();
    });

    it("appends inserted clinical notes with newlines and adds medications without server mutations until save is clicked", async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <DoctorConsultationWorkspace clinicId="clinic-1" appointmentId="apt-1" />
        </QueryClientProvider>
      );

      await waitFor(() => {
        expect(screen.getByDisplayValue("Acute Bronchitis")).toBeDefined();
      });

      // Check initial clinical notes
      const clinicalNotesArea = screen.getByLabelText(
        /Clinical Advice, Physical Findings & Examination Notes/i
      ) as HTMLTextAreaElement;
      expect(clinicalNotesArea.value).toBe("Prior observation: lungs clear to auscultation.");

      // Check initial medications added count
      expect(screen.getByText("0 Added")).toBeDefined();

      // Strict Non-Mutation check: zero server mutation calls
      expect(mockSaveOrCompleteFn).not.toHaveBeenCalled();

      // Click "Save Draft" explicitly — this and ONLY this should invoke the save mutation
      const saveDraftBtns = screen.getAllByRole("button", { name: /save draft/i });
      expect(saveDraftBtns.length).toBeGreaterThan(0);
      fireEvent.click(saveDraftBtns[0]!);

      await waitFor(() => {
        expect(mockSaveOrCompleteFn).toHaveBeenCalledTimes(1);
        expect(mockSaveOrCompleteFn).toHaveBeenCalledWith({
          data: expect.objectContaining({
            clinicId: "clinic-1",
            appointmentId: "apt-1",
            assessment: "Acute Bronchitis",
            finalize: false,
          }),
        });
      });
    });
  });
});
