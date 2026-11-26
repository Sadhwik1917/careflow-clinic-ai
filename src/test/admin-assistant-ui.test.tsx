import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import * as React from "react";
import {
  AdminAiAssistant,
  GOVERNANCE_PRESET_PROMPTS,
} from "@/components/careflow/admin-ai-assistant";
import type { AdminRagSearchInput, AdminRagSearchOutput } from "@/lib/assistant.server";
import type { RagPassage } from "@/lib/rag";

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

const sampleSources: RagPassage[] = [
  {
    chunkId: "chunk-verification-1",
    documentId: "doc-verification",
    sourceKey: "governance/clinic-verification-policy",
    title: "Platform Clinic Verification Policy & Reverification Guidelines",
    content: "Mandatory 6-month periodic reverification runs hourly via private.run_reverification_maintenance.",
    similarity: 0.92,
    domain: "CONFIDENTIAL",
  },
  {
    chunkId: "chunk-compliance-1",
    documentId: "doc-compliance",
    sourceKey: "governance/platform-compliance-rules",
    title: "Platform Compliance Rules, Security Boundaries & RBAC Enforcement",
    content: "Vector embeddings and knowledge chunks are physically segregated into three isolated tables.",
    similarity: 0.88,
    domain: "CONFIDENTIAL",
  },
];

describe("Sub-Stage 2.2: Super Admin AI Assistant Drawer UI Component (AdminAiAssistant)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("1. Renders drawer header, CONFIDENTIAL / Unmetered badges, and preset governance quick-prompt chips when open", () => {
    render(<AdminAiAssistant open={true} onOpenChange={vi.fn()} />);

    // Header & Badges
    expect(screen.getByText("Platform Governance Co-Pilot")).toBeDefined();
    expect(screen.getByText("CONFIDENTIAL")).toBeDefined();
    expect(screen.getByText("Unmetered")).toBeDefined();
    expect(screen.getByRole("button", { name: /clear chat/i })).toBeDefined();

    // Welcome state title
    expect(screen.getByText("CareFlow Governance Intelligence")).toBeDefined();

    // All 4 preset prompt chips
    for (const prompt of GOVERNANCE_PRESET_PROMPTS) {
      expect(screen.getByText(prompt)).toBeDefined();
    }

    // Input controls
    expect(screen.getByLabelText("Governance query input")).toBeDefined();
    expect(screen.getByLabelText("Send message")).toBeDefined();
  });

  it("2. Clicking a quick-prompt chip invokes adminRagSearch and renders synthesized answer and citation badges", async () => {
    const mockSearch = vi.fn(async ({ data }: { data: AdminRagSearchInput }): Promise<AdminRagSearchOutput> => {
      return {
        answer: "Initial clinic verification requires municipal health license and medical council registration.",
        sources: sampleSources,
        domain: "CONFIDENTIAL",
      };
    });

    render(<AdminAiAssistant open={true} onOpenChange={vi.fn()} searchFn={mockSearch} />);

    const chipText = "Summarize clinic verification & 6-month reverification rules";
    const chipButton = screen.getByText(chipText);
    fireEvent.click(chipButton);

    // Verify search was invoked with exact prompt
    await waitFor(() => {
      expect(mockSearch).toHaveBeenCalledWith({
        data: expect.objectContaining({
          queryText: chipText,
          matchCount: 5,
        }),
      });
    });

    // Verify user message appears in thread
    expect(screen.getByText(chipText)).toBeDefined();

    // Verify synthesized answer rendered
    await waitFor(() => {
      expect(
        screen.getByText(
          "Initial clinic verification requires municipal health license and medical council registration."
        )
      ).toBeDefined();
    });

    // Verify policy citations rendered with title, sourceKey, and similarity
    expect(screen.getByText(/Policy Citations/i)).toBeDefined();
    expect(
      screen.getByText("Platform Clinic Verification Policy & Reverification Guidelines")
    ).toBeDefined();
    expect(screen.getByText("governance/clinic-verification-policy")).toBeDefined();
    expect(screen.getByText("92% match")).toBeDefined();

    expect(
      screen.getByText("Platform Compliance Rules, Security Boundaries & RBAC Enforcement")
    ).toBeDefined();
    expect(screen.getByText("governance/platform-compliance-rules")).toBeDefined();
    expect(screen.getByText("88% match")).toBeDefined();
  });

  it("3. Submitting a custom query via input box calls adminRagSearch and appends user and assistant messages", async () => {
    const mockSearch = vi.fn(async ({ data }: { data: AdminRagSearchInput }): Promise<AdminRagSearchOutput> => {
      return {
        answer: `Max AI tier provides 2,500 monthly AI credits and multi-clinic routing.`,
        sources: [sampleSources[0]!],
        domain: "CONFIDENTIAL",
      };
    });

    render(<AdminAiAssistant open={true} onOpenChange={vi.fn()} searchFn={mockSearch} />);

    const input = screen.getByLabelText("Governance query input");
    fireEvent.change(input, { target: { value: "What are the Max AI credit allocations?" } });

    const sendBtn = screen.getByLabelText("Send message");
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);

    // Verify query was sent
    await waitFor(() => {
      expect(mockSearch).toHaveBeenCalledWith({
        data: expect.objectContaining({
          queryText: "What are the Max AI credit allocations?",
        }),
      });
    });

    // User message is shown
    expect(screen.getByText("What are the Max AI credit allocations?")).toBeDefined();

    // Assistant response is shown
    await waitFor(() => {
      expect(
        screen.getByText("Max AI tier provides 2,500 monthly AI credits and multi-clinic routing.")
      ).toBeDefined();
    });

    // Input field was cleared after sending
    expect((input as HTMLTextAreaElement).value).toBe("");
  });

  it("4. Displays an error state with a functional Retry button when adminRagSearch rejects", async () => {
    let callCount = 0;
    const mockSearch = vi.fn(async (): Promise<AdminRagSearchOutput> => {
      callCount++;
      if (callCount === 1) {
        throw new Error("AI_UNAVAILABLE");
      }
      return {
        answer: "Recovered successfully on retry.",
        sources: [],
        domain: "CONFIDENTIAL",
      };
    });

    render(<AdminAiAssistant open={true} onOpenChange={vi.fn()} searchFn={mockSearch} />);

    const input = screen.getByLabelText("Governance query input");
    fireEvent.change(input, { target: { value: "Test error handling" } });
    fireEvent.click(screen.getByLabelText("Send message"));

    // Verify error state is shown
    await waitFor(() => {
      expect(
        screen.getAllByText(
          "The AI assistant is temporarily unavailable. Please retry shortly."
        ).length
      ).toBeGreaterThan(0);
    });

    // Find and click the Retry button
    const retryButtons = screen.getAllByRole("button", { name: /retry/i });
    expect(retryButtons.length).toBeGreaterThan(0);
    fireEvent.click(retryButtons[0]!);

    // Verify retry succeeds and displays the recovered message
    await waitFor(() => {
      expect(screen.getByText("Recovered successfully on retry.")).toBeDefined();
    });
  });

  it("5. Clicking 'Clear Chat' resets message history back to initial welcome/quick-prompt state", async () => {
    const mockSearch = vi.fn(async (): Promise<AdminRagSearchOutput> => {
      return {
        answer: "Governance policy answer.",
        sources: [],
        domain: "CONFIDENTIAL",
      };
    });

    render(<AdminAiAssistant open={true} onOpenChange={vi.fn()} searchFn={mockSearch} />);

    // Click a preset chip to start conversation
    fireEvent.click(
      screen.getByText("Explain subscription tier AI credit limits & throttling")
    );

    await waitFor(() => {
      expect(screen.getByText("Governance policy answer.")).toBeDefined();
    });

    // Clear Chat button
    const clearBtn = screen.getByRole("button", { name: /clear chat/i });
    fireEvent.click(clearBtn);

    // Welcome state and quick prompts are restored
    expect(screen.queryByText("Governance policy answer.")).toBeNull();
    expect(screen.getByText("CareFlow Governance Intelligence")).toBeDefined();
    expect(
      screen.getByText("Explain subscription tier AI credit limits & throttling")
    ).toBeDefined();
  });

  it("supports uncontrolled trigger mode and initialPrompt auto-execution", async () => {
    const mockSearch = vi.fn(async (): Promise<AdminRagSearchOutput> => {
      return {
        answer: "Auto-executed answer for initial prompt.",
        sources: [],
        domain: "CONFIDENTIAL",
      };
    });

    render(
      <AdminAiAssistant
        trigger={<button>Open Co-Pilot</button>}
        initialPrompt="Review platform RLS boundaries & RBAC security policies"
        searchFn={mockSearch}
      />
    );

    // Initially sheet content is not visible
    expect(screen.queryByText("Platform Governance Co-Pilot")).toBeNull();

    // Click trigger
    fireEvent.click(screen.getByText("Open Co-Pilot"));

    // Co-Pilot opens and triggers the initialPrompt
    await waitFor(() => {
      expect(screen.getByText("Platform Governance Co-Pilot")).toBeDefined();
      expect(mockSearch).toHaveBeenCalledWith({
        data: expect.objectContaining({
          queryText: "Review platform RLS boundaries & RBAC security policies",
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Auto-executed answer for initial prompt.")).toBeDefined();
    });
  });
});
