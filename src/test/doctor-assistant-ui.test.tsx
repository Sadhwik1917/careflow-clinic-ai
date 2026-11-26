import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import * as React from "react";
import {
  DoctorAiAssistant,
  CLINICAL_PRESET_PROMPTS,
} from "@/components/careflow/doctor-ai-assistant";
import type { DoctorPatientRagOutput } from "@/lib/assistant.server";
import type { ClinicalCitation, PatientTimelineMetadata } from "@/lib/rag";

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

const sampleCitations: ClinicalCitation[] = [
  {
    id: "cite-consult-1",
    sourceType: "CONSULTATION",
    label: "Consultation - 12 Oct 2026",
    recordedAt: "2026-10-12T10:30:00Z",
    summary: "Chief complaint of persistent dry cough and fatigue. Prescribed Azithromycin.",
  },
  {
    id: "cite-vitals-1",
    sourceType: "VITALS",
    label: "Vitals - 12 Oct 2026",
    recordedAt: "2026-10-12T10:15:00Z",
    summary: "BP 128/82 mmHg, HR 76 bpm, SpO2 98%, Temp 98.6 F.",
  },
  {
    id: "cite-rx-1",
    sourceType: "PRESCRIPTION",
    label: "Prescription - 12 Oct 2026",
    recordedAt: "2026-10-12T10:35:00Z",
    summary: "Azithromycin 500mg - 1-0-0 After Meal for 3 days.",
  },
  {
    id: "cite-sop-1",
    sourceType: "KNOWLEDGE",
    label: "Adult Respiratory Infection Protocol",
    sourceKey: "clinical/respiratory-guidelines-2026",
    summary: "First-line empirical treatment guidelines for community-acquired respiratory presentations.",
    similarity: 0.89,
  },
];

const sampleTimelineMetadata: PatientTimelineMetadata = {
  consultationsCount: 4,
  vitalsCount: 6,
  prescriptionsCount: 3,
  truncated: false,
  contextChars: 2450,
};

const sampleOutput: DoctorPatientRagOutput = {
  answer: "Patient has a history of respiratory symptoms with stable vitals.",
  sources: [],
  patientContextSummary: {
    patientName: "Jane Doe",
    patientNumber: "P-10492",
    consultationsCount: 4,
    vitalsCount: 6,
    prescriptionsCount: 3,
  },
  citations: sampleCitations,
  timelineMetadata: sampleTimelineMetadata,
};

describe("Sub-Stage 4.1: Doctor Clinical Assistant UI Component (DoctorAiAssistant)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("1. Renders drawer header (Clinical Encounter Co-Pilot), active patient badge, draft-only safety notice, and preset clinical quick-prompt chips when open", () => {
    render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        open={true}
        onOpenChange={vi.fn()}
      />
    );

    // Header & Badges
    expect(screen.getAllByText("Clinical Encounter Co-Pilot").length).toBeGreaterThan(0);
    expect(screen.getByText("Jane Doe")).toBeDefined();
    expect(screen.getByText("#P-10492")).toBeDefined();
    expect(screen.getByText("Metered")).toBeDefined();
    expect(screen.getByRole("button", { name: /clear chat/i })).toBeDefined();

    // Draft-Only Clinical Safety Banner
    expect(
      screen.getByText(
        "Clinical decision support only — AI responses are drafts and never modify patient records automatically."
      )
    ).toBeDefined();

    // Preset clinical quick-prompt chips
    for (const prompt of CLINICAL_PRESET_PROMPTS) {
      expect(screen.getByText(prompt)).toBeDefined();
    }

    // Input controls
    expect(screen.getByLabelText("Clinical query input")).toBeDefined();
    expect(screen.getByLabelText("Send message")).toBeDefined();
  });

  it("2. Clicking a clinical quick-prompt chip calls doctorPatientRagSearch with { clinicId, patientId, queryText }, renders the synthesized Markdown answer, shows timelineMetadata counts, and displays ClinicalCitation badges across CONSULTATION, VITALS, PRESCRIPTION, and KNOWLEDGE", async () => {
    const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => {
      return sampleOutput;
    });

    render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        open={true}
        onOpenChange={vi.fn()}
        searchFn={mockSearch}
      />
    );

    const chipText = "Summarize patient longitudinal history & vital trends";
    const chipButton = screen.getByText(chipText);
    fireEvent.click(chipButton);

    // Verify search was invoked with exact clinicId, patientId, and prompt queryText
    await waitFor(() => {
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          clinicId: "clinic-1",
          patientId: "patient-1",
          queryText: chipText,
          matchCount: 5,
        })
      );
    });

    // Verify user message appears in thread
    expect(screen.getByText(chipText)).toBeDefined();

    // Verify synthesized Markdown answer rendered
    await waitFor(() => {
      expect(
        screen.getByText("Patient has a history of respiratory symptoms with stable vitals.")
      ).toBeDefined();
    });

    // Verify timeline metadata counts
    expect(screen.getByText(/Consultations: 4/)).toBeDefined();
    expect(screen.getByText(/Vitals: 6/)).toBeDefined();
    expect(screen.getByText(/Prescriptions: 3/)).toBeDefined();

    // Verify multi-source ClinicalCitation badges
    expect(screen.getByText("Consultation - 12 Oct 2026")).toBeDefined();
    expect(screen.getByText("CONSULTATION")).toBeDefined();

    expect(screen.getByText("Vitals - 12 Oct 2026")).toBeDefined();
    expect(screen.getByText("VITALS")).toBeDefined();

    expect(screen.getByText("Prescription - 12 Oct 2026")).toBeDefined();
    expect(screen.getByText("PRESCRIPTION")).toBeDefined();

    expect(screen.getByText("Adult Respiratory Infection Protocol")).toBeDefined();
    expect(screen.getByText("KNOWLEDGE")).toBeDefined();
    expect(screen.getByText("89% match")).toBeDefined();
  });

  it("3. Submitting a custom query via the textarea input appends user and assistant turns and renders citations", async () => {
    const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => {
      return {
        ...sampleOutput,
        answer: "Blood pressure has stabilized around 120/80 mmHg over the last 3 visits.",
      };
    });

    render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        open={true}
        onOpenChange={vi.fn()}
        searchFn={mockSearch}
      />
    );

    const input = screen.getByLabelText("Clinical query input");
    fireEvent.change(input, {
      target: { value: "What was the patient's blood pressure trend over the last 3 visits?" },
    });

    const sendBtn = screen.getByLabelText("Send message");
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);

    // Verify query was sent
    await waitFor(() => {
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          clinicId: "clinic-1",
          patientId: "patient-1",
          queryText: "What was the patient's blood pressure trend over the last 3 visits?",
        })
      );
    });

    // User message is shown
    expect(
      screen.getByText("What was the patient's blood pressure trend over the last 3 visits?")
    ).toBeDefined();

    // Assistant response is shown
    await waitFor(() => {
      expect(
        screen.getByText(
          "Blood pressure has stabilized around 120/80 mmHg over the last 3 visits."
        )
      ).toBeDefined();
    });

    // Input field was cleared after sending
    expect((input as HTMLTextAreaElement).value).toBe("");
  });

  it("4. Displays tailored quota/error messages (including AI_LIMIT_REACHED) with a functional Retry button when searchFn rejects", async () => {
    let callCount = 0;
    const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => {
      callCount++;
      if (callCount === 1) {
        throw new Error("AI_LIMIT_REACHED");
      }
      return {
        ...sampleOutput,
        answer: "Recovered successfully on retry after quota check.",
      };
    });

    render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        open={true}
        onOpenChange={vi.fn()}
        searchFn={mockSearch}
      />
    );

    const input = screen.getByLabelText("Clinical query input");
    fireEvent.change(input, { target: { value: "Review vital trends" } });
    fireEvent.click(screen.getByLabelText("Send message"));

    // Verify tailored AI_LIMIT_REACHED message is shown
    await waitFor(() => {
      expect(
        screen.getAllByText(
          "Monthly clinic AI credit limit reached. Please contact your Clinic Owner to upgrade or top up credits."
        ).length
      ).toBeGreaterThan(0);
    });

    // Find and click the Retry button
    const retryButtons = screen.getAllByRole("button", { name: /retry/i });
    expect(retryButtons.length).toBeGreaterThan(0);
    fireEvent.click(retryButtons[0]!);

    // Verify retry succeeds and displays the recovered message
    await waitFor(() => {
      expect(
        screen.getByText("Recovered successfully on retry after quota check.")
      ).toBeDefined();
    });
  });

  it("5. Automatically clears chat history and timeline metadata when patientId changes", async () => {
    const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => {
      return sampleOutput;
    });

    const { rerender } = render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        open={true}
        onOpenChange={vi.fn()}
        searchFn={mockSearch}
      />
    );

    // Submit a query for patient-1
    fireEvent.click(
      screen.getByText("Summarize patient longitudinal history & vital trends")
    );

    await waitFor(() => {
      expect(
        screen.getByText("Patient has a history of respiratory symptoms with stable vitals.")
      ).toBeDefined();
      expect(screen.getByText(/Consultations: 4/)).toBeDefined();
    });

    // Switch to patient-2
    rerender(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-2"
        patientName="John Smith"
        patientNumber="P-10493"
        open={true}
        onOpenChange={vi.fn()}
        searchFn={mockSearch}
      />
    );

    // Chat history and timeline metadata from patient-1 must be cleared immediately
    await waitFor(() => {
      expect(
        screen.queryByText("Patient has a history of respiratory symptoms with stable vitals.")
      ).toBeNull();
      expect(screen.queryByText(/Consultations: 4/)).toBeNull();
    });

    // Welcome screen and presets are restored for the new patient
    expect(screen.getByText("John Smith")).toBeDefined();
    expect(screen.getByText("#P-10493")).toBeDefined();
    expect(
      screen.getByText("Summarize patient longitudinal history & vital trends")
    ).toBeDefined();
  });

  it("6. Clicking Clear Chat resets conversation history back to the initial quick-prompt welcome state", async () => {
    const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => {
      return sampleOutput;
    });

    render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        open={true}
        onOpenChange={vi.fn()}
        searchFn={mockSearch}
      />
    );

    // Click a preset chip to start conversation
    fireEvent.click(
      screen.getByText("Check active medications for potential interactions or contraindications")
    );

    await waitFor(() => {
      expect(
        screen.getByText("Patient has a history of respiratory symptoms with stable vitals.")
      ).toBeDefined();
    });

    // Click Clear Chat button
    const clearBtn = screen.getByRole("button", { name: /clear chat/i });
    fireEvent.click(clearBtn);

    // Welcome state and quick prompts are restored
    expect(
      screen.queryByText("Patient has a history of respiratory symptoms with stable vitals.")
    ).toBeNull();
    expect(
      screen.getByText("Check active medications for potential interactions or contraindications")
    ).toBeDefined();
  });

  it("supports uncontrolled trigger mode and initialPrompt auto-execution", async () => {
    const mockSearch = vi.fn(async (): Promise<DoctorPatientRagOutput> => {
      return {
        ...sampleOutput,
        answer: "Auto-executed answer for clinical co-pilot initial prompt.",
      };
    });

    render(
      <DoctorAiAssistant
        clinicId="clinic-1"
        patientId="patient-1"
        patientName="Jane Doe"
        patientNumber="P-10492"
        trigger={<button>Open Clinical Co-Pilot</button>}
        initialPrompt="Summarize patient longitudinal history & vital trends"
        searchFn={mockSearch}
      />
    );

    // Initially sheet content is not visible
    expect(screen.queryByText("Clinical Encounter Co-Pilot")).toBeNull();

    // Click trigger
    fireEvent.click(screen.getByText("Open Clinical Co-Pilot"));

    // Co-Pilot opens and triggers the initialPrompt
    await waitFor(() => {
      expect(screen.getAllByText("Clinical Encounter Co-Pilot").length).toBeGreaterThan(0);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          clinicId: "clinic-1",
          patientId: "patient-1",
          queryText: "Summarize patient longitudinal history & vital trends",
        })
      );
    });

    await waitFor(() => {
      expect(
        screen.getByText("Auto-executed answer for clinical co-pilot initial prompt.")
      ).toBeDefined();
    });
  });
});
