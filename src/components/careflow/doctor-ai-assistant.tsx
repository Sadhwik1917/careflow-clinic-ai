/**
 * Doctor Clinical Assistant UI Component (Phase-2 Sub-Stage 4.1 & 4.2).
 *
 * Dedicated slide-over AI co-pilot drawer for verified clinic doctors.
 * Connected to the metered doctorPatientRagSearch server function to synthesize
 * longitudinal patient records (consultations, vitals, active prescriptions)
 * alongside CLINIC and SHAREABLE clinical guidelines.
 *
 * Includes Human-in-the-Loop (HITL) drafting controls allowing attending physicians
 * to review, insert clinical notes, and apply suggested prescriptions into local form state
 * with zero direct database mutations.
 */

import * as React from "react";
import { useServerFn } from "@tanstack/react-start";
import ReactMarkdown from "react-markdown";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  FileText,
  Pill,
  RotateCcw,
  Sparkles,
  Stethoscope,
} from "lucide-react";

import { doctorPatientRagSearch } from "@/lib/assistant.server";
import type { DoctorPatientRagOutput } from "@/lib/assistant.server";
import type { ClinicalCitation, PatientTimelineMetadata } from "@/lib/rag";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import AITextLoading from "@/components/kokonutui/ai-text-loading";

// ---------------------------------------------------------------------------
// 1. Clinical Preset Quick-Prompts
// ---------------------------------------------------------------------------

export const CLINICAL_PRESET_PROMPTS = [
  "Summarize patient longitudinal history & vital trends",
  "Check active medications for potential interactions or contraindications",
  "Draft clinical assessment & follow-up plan based on recent visits",
  "Review clinic SOPs and treatment guidelines for this presentation",
] as const;

export type ClinicalPresetPrompt = (typeof CLINICAL_PRESET_PROMPTS)[number];

// ---------------------------------------------------------------------------
// 2. Types & Interfaces
// ---------------------------------------------------------------------------

export interface PrescriptionDraftItem {
  medicationName: string;
  dosage: string;
  frequency: string;
  duration: string;
  mealTiming?: "AFTER_MEAL" | "BEFORE_MEAL" | "WITH_MEAL" | "EMPTY_STOMACH" | undefined;
  instructions?: string | undefined;
}

export interface DoctorAiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  citations?: ClinicalCitation[] | undefined;
  timelineMetadata?: PatientTimelineMetadata | undefined;
  status?: "pending" | "done" | "error" | undefined;
  error?: string | undefined;
  query?: string | undefined;
}

export interface DoctorAiAssistantProps {
  clinicId: string;
  patientId: string;
  patientName?: string | undefined;
  patientNumber?: string | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  trigger?: React.ReactNode | undefined;
  initialPrompt?: string | undefined;
  searchFn?: ((input: {
    clinicId: string;
    patientId: string;
    queryText: string;
    matchCount?: number | undefined;
    similarityThreshold?: number | undefined;
  }) => Promise<DoctorPatientRagOutput>) | undefined;
  onInsertClinicalNotes?: ((draftText: string) => void) | undefined;
  onApplyPrescriptionDraft?: ((items: PrescriptionDraftItem[]) => void) | undefined;
}

export interface DoctorAiCopilotContextValue {
  isOpen: boolean;
  openCopilot: (prompt?: string | undefined) => void;
  closeCopilot: () => void;
}

export const DoctorAiCopilotContext = React.createContext<DoctorAiCopilotContextValue | null>(null);

export function useDoctorAiCopilot(): DoctorAiCopilotContextValue {
  const ctx = React.useContext(DoctorAiCopilotContext);
  return (
    ctx ?? {
      isOpen: false,
      openCopilot: () => {},
      closeCopilot: () => {},
    }
  );
}

// ---------------------------------------------------------------------------
// 3. HITL Medication Extraction Helper
// ---------------------------------------------------------------------------

/**
 * Deterministically parses structured medication lines from assistant responses
 * (e.g. "- MedicationName 500mg — 1-0-1 for 5 days (After meal)")
 * so doctors can apply suggested prescriptions with one click into local form state.
 */
export function extractPrescriptionDrafts(content: string): PrescriptionDraftItem[] {
  if (!content || !content.trim()) return [];

  const items: PrescriptionDraftItem[] = [];
  const lines = content.split("\n");

  const bulletPattern = /^(?:[-*•+]|\d+[.)])\s+(.*)$/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const match = line.match(bulletPattern);
    const text = match ? match[1]!.trim() : line;

    // Frequencies (e.g. 1-0-1, 1-1-1, Once daily, Twice daily, SOS)
    const freqMatch = text.match(
      /\b(1-0-1|1-0-0|0-1-0|0-0-1|1-1-1|1-1-0|0-1-1|Once daily|Twice daily|Thrice daily|Once a day|Twice a day|Thrice a day|SOS|As needed)\b/i
    );
    // Dosages (e.g. 500mg, 650 mg, 10ml, 1 tablet)
    const dosageMatch = text.match(
      /\b(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|IU|tablets?|capsules?|puffs?))\b/i
    );
    // Durations (e.g. 3 days, 5 days, 1 week)
    const durationMatch = text.match(
      /\b(?:for\s+)?(\d+\s*(?:days?|weeks?|months?))\b/i
    );

    const isExplicitRx = /^(?:Rx|Prescription|Medication)\s*[:\-]/i.test(text);

    // Identify candidate medication line
    if ((dosageMatch && freqMatch) || (isExplicitRx && (dosageMatch || freqMatch))) {
      let remaining = text.replace(/^(?:Rx|Prescription|Medication)\s*[:\-]\s*/i, "");

      // Determine medication name: text before the dosage or frequency
      let medName = "";
      if (dosageMatch && dosageMatch.index !== undefined) {
        medName = remaining.slice(0, dosageMatch.index).trim();
      } else if (freqMatch && freqMatch.index !== undefined) {
        medName = remaining.slice(0, freqMatch.index).trim();
      }

      // Clean up punctuation from medName
      medName = medName.replace(/^[*_#\s]+|[*_#\s:\-—–,]+$/g, "").trim();

      if (!medName) {
        const words = remaining.split(/\s+/);
        medName = words.slice(0, 2).join(" ");
      }

      const dosage = dosageMatch ? dosageMatch[1]!.trim() : "";
      const frequency = freqMatch ? freqMatch[1]!.trim() : "1-0-1";
      const duration = durationMatch ? durationMatch[1]!.trim() : "5 days";

      // Detect meal timing if present
      let mealTiming: "AFTER_MEAL" | "BEFORE_MEAL" | "WITH_MEAL" | "EMPTY_STOMACH" | undefined = undefined;
      if (/after\s+meal/i.test(text)) mealTiming = "AFTER_MEAL";
      else if (/before\s+meal/i.test(text)) mealTiming = "BEFORE_MEAL";
      else if (/with\s+meal/i.test(text)) mealTiming = "WITH_MEAL";
      else if (/empty\s+stomach/i.test(text)) mealTiming = "EMPTY_STOMACH";

      // Any additional instructions (e.g. parenthetical notes)
      let instructions: string | undefined = undefined;
      const notesMatch = text.match(/\(([^)]+)\)/);
      if (notesMatch) {
        instructions = notesMatch[1]!.trim();
      }

      if (medName) {
        items.push({
          medicationName: medName,
          dosage,
          frequency,
          duration,
          ...(mealTiming ? { mealTiming } : {}),
          ...(instructions ? { instructions } : {}),
        });
      }
    }
  }

  return items;
}

// ---------------------------------------------------------------------------
// 4. Error Formatter
// ---------------------------------------------------------------------------

export function formatDoctorAiError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (msg.includes("AI_LIMIT_REACHED")) {
    return "Monthly clinic AI credit limit reached. Please contact your Clinic Owner to upgrade or top up credits.";
  }
  if (msg.includes("AI_NOT_INCLUDED")) {
    return "AI Clinical Co-Pilot is not included in your clinic's current subscription plan.";
  }
  if (msg.includes("AI_RATE_LIMITED")) {
    return "AI service is temporarily busy. Please retry in a moment.";
  }
  if (msg.includes("NOT_AUTHORISED")) {
    return "You are not authorized to access AI clinical insights for this patient.";
  }
  if (msg.includes("AI_UNAVAILABLE")) {
    return "The AI clinical assistant is temporarily unavailable. Please retry shortly.";
  }
  if (msg.includes("INVALID_INPUT")) {
    return "The query was invalid or empty. Please check your question.";
  }
  return msg || "An unexpected error occurred while querying the clinical assistant.";
}

// ---------------------------------------------------------------------------
// 5. Main Component: DoctorAiAssistant
// ---------------------------------------------------------------------------

export function DoctorAiAssistant({
  clinicId,
  patientId,
  patientName,
  patientNumber,
  open,
  onOpenChange,
  trigger,
  initialPrompt,
  searchFn,
  onInsertClinicalNotes,
  onApplyPrescriptionDraft,
}: DoctorAiAssistantProps) {
  // Support both controlled and uncontrolled open state
  const [internalOpen, setInternalOpen] = React.useState(false);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) {
        setInternalOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange]
  );

  // Default server function for doctor RAG search
  const defaultSearch = useServerFn(doctorPatientRagSearch);

  // Chat thread state
  const [messages, setMessages] = React.useState<DoctorAiMessage[]>([]);
  const [input, setInput] = React.useState("");
  const [isLoading, setIsLoading] = React.useState(false);
  const [errorBanner, setErrorBanner] = React.useState<string | null>(null);
  const [lastFailedQuery, setLastFailedQuery] = React.useState<string | null>(null);

  // HITL confirmation state maps per message
  const [insertedNotesMap, setInsertedNotesMap] = React.useState<Record<string, boolean>>({});
  const [appliedRxMap, setAppliedRxMap] = React.useState<Record<string, boolean>>({});

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const initialPromptProcessedRef = React.useRef<string | null>(null);

  // Cross-patient context reset guardrail:
  // Whenever patientId or clinicId changes, reset messages, metadata, HITL confirmations, and error states immediately.
  const previousPatientRef = React.useRef<{ clinicId: string; patientId: string } | null>(null);

  React.useEffect(() => {
    if (
      previousPatientRef.current &&
      (previousPatientRef.current.patientId !== patientId ||
        previousPatientRef.current.clinicId !== clinicId)
    ) {
      setMessages([]);
      setInput("");
      setErrorBanner(null);
      setLastFailedQuery(null);
      setInsertedNotesMap({});
      setAppliedRxMap({});
      initialPromptProcessedRef.current = null;
    }
    previousPatientRef.current = { clinicId, patientId };
  }, [clinicId, patientId]);

  // Scroll to bottom when messages update
  React.useEffect(() => {
    if (scrollRef.current?.scrollIntoView) {
      scrollRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isLoading]);

  // Execute search callback
  const executeSearch = React.useCallback(
    async (queryToSend: string) => {
      const payload = {
        clinicId,
        patientId,
        queryText: queryToSend,
        matchCount: 5,
        similarityThreshold: 0.0,
      };
      if (searchFn) {
        return await searchFn(payload);
      }
      return await defaultSearch({ data: payload });
    },
    [clinicId, patientId, searchFn, defaultSearch]
  );

  // Send message
  const handleSend = React.useCallback(
    async (queryToSend: string) => {
      const q = queryToSend.trim();
      if (!q || isLoading) return;

      setErrorBanner(null);
      setLastFailedQuery(null);
      setInput("");

      const userMsgId = crypto.randomUUID();
      const botMsgId = crypto.randomUUID();

      setMessages((prev) => [
        ...prev,
        { id: userMsgId, role: "user", text: q },
        { id: botMsgId, role: "assistant", text: "", status: "pending", query: q },
      ]);

      setIsLoading(true);

      try {
        const response = await executeSearch(q);

        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  text: response.answer,
                  citations: response.citations,
                  timelineMetadata: response.timelineMetadata,
                  status: "done",
                }
              : m
          )
        );
      } catch (err) {
        const formattedError = formatDoctorAiError(err);
        setErrorBanner(formattedError);
        setLastFailedQuery(q);

        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  text: formattedError,
                  status: "error",
                  error: formattedError,
                }
              : m
          )
        );
      } finally {
        setIsLoading(false);
      }
    },
    [executeSearch, isLoading]
  );

  // Handle initialPrompt auto-trigger or auto-populate when drawer opens
  React.useEffect(() => {
    if (
      isOpen &&
      initialPrompt &&
      initialPrompt.trim() &&
      initialPromptProcessedRef.current !== initialPrompt.trim()
    ) {
      initialPromptProcessedRef.current = initialPrompt.trim();
      void handleSend(initialPrompt.trim());
    }
  }, [isOpen, initialPrompt, handleSend]);

  // Clear chat thread
  const handleClearChat = React.useCallback(() => {
    setMessages([]);
    setInput("");
    setErrorBanner(null);
    setLastFailedQuery(null);
    setInsertedNotesMap({});
    setAppliedRxMap({});
    initialPromptProcessedRef.current = null;
  }, []);

  // Retry last query or specific message
  const handleRetry = React.useCallback(
    (queryToRetry?: string) => {
      const targetQuery = queryToRetry ?? lastFailedQuery;
      if (targetQuery) {
        void handleSend(targetQuery);
      }
    },
    [lastFailedQuery, handleSend]
  );

  // Key down in textarea: Enter sends, Shift+Enter adds newline
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend(input);
    }
  };

  return (
    <Sheet open={isOpen} onOpenChange={handleOpenChange}>
      {trigger && <SheetTrigger asChild>{trigger}</SheetTrigger>}
      <SheetContent
        side="right"
        className="w-full sm:max-w-xl flex flex-col p-0 gap-0 h-full border-l shadow-2xl bg-background"
        aria-describedby="doctor-copilot-desc"
      >
        {/* Header */}
        <SheetHeader className="p-4 sm:p-5 border-b border-border bg-card/60 backdrop-blur-xs flex flex-row items-center justify-between space-y-0 text-left">
          <div className="flex flex-col gap-1 pr-6">
            <div className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Stethoscope className="size-4" aria-hidden="true" />
              </span>
              <SheetTitle className="text-base sm:text-lg font-bold text-foreground">
                Clinical Encounter Co-Pilot
              </SheetTitle>
            </div>
            <SheetDescription id="doctor-copilot-desc" className="text-xs text-muted-foreground">
              Longitudinal patient history & clinical guidelines co-pilot
            </SheetDescription>
            <div className="flex flex-wrap items-center gap-1.5 mt-1">
              {patientName && (
                <Badge
                  variant="outline"
                  className="text-[10px] font-semibold border-primary/40 text-primary bg-primary/10"
                >
                  {patientName}
                </Badge>
              )}
              {patientNumber && (
                <Badge variant="outline" className="text-[10px] font-mono text-muted-foreground">
                  #{patientNumber}
                </Badge>
              )}
              <Badge variant="secondary" className="text-[10px] font-medium">
                Metered
              </Badge>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleClearChat}
            className="text-xs text-muted-foreground hover:text-foreground h-8 px-2.5 mr-6 shrink-0"
            aria-label="Clear Chat"
          >
            <RotateCcw className="size-3.5 mr-1" />
            Clear Chat
          </Button>
        </SheetHeader>

        {/* Draft-Only Clinical Safety Banner */}
        <div
          role="note"
          aria-label="Clinical Safety Notice"
          className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-2 text-[11px] font-medium text-amber-800 dark:text-amber-300 flex items-center gap-2"
        >
          <AlertCircle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            Clinical decision support only — AI responses are drafts and never modify patient records automatically.
          </span>
        </div>

        {/* Message Thread Body */}
        <ScrollArea className="flex-1 p-4 sm:p-5 overflow-y-auto">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-center space-y-4">
              <span className="flex size-12 items-center justify-center rounded-full bg-secondary text-primary">
                <Stethoscope className="size-6" aria-hidden="true" />
              </span>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">
                  Clinical Encounter Co-Pilot
                </h3>
                <p className="max-w-sm text-xs text-muted-foreground">
                  Synthesize longitudinal patient consultations, vitals trends, and active prescriptions alongside verified clinic SOPs and medical guidelines.
                </p>
              </div>

              {/* Clinical Quick-Prompt Shortcuts */}
              <div className="w-full max-w-md pt-3 text-left space-y-2">
                <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
                  <Sparkles className="size-3 text-primary" />
                  Clinical Quick-Prompt Shortcuts
                </p>
                <div className="grid gap-2">
                  {CLINICAL_PRESET_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      disabled={isLoading}
                      onClick={() => void handleSend(prompt)}
                      className="group flex items-start gap-2.5 rounded-lg border border-border/80 bg-card/60 hover:bg-accent/60 p-3 text-left text-xs text-foreground transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Sparkles className="size-3.5 shrink-0 text-primary mt-0.5 group-hover:scale-110 transition-transform" />
                      <span className="leading-relaxed">{prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-5" aria-live="polite">
              {messages.map((m) =>
                m.role === "user" ? (
                  <div
                    key={m.id}
                    className="ml-auto max-w-[85%] rounded-2xl rounded-tr-xs bg-primary px-4 py-2.5 text-sm text-primary-foreground shadow-xs"
                  >
                    <p className="whitespace-pre-wrap break-words">{m.text}</p>
                  </div>
                ) : (
                  <div key={m.id} className="max-w-full space-y-2 text-sm">
                    {m.status === "pending" ? (
                      <div className="py-2">
                        <AITextLoading
                          className="justify-start text-xs font-medium text-muted-foreground"
                          label="AI Clinical Co-Pilot is synthesizing patient records and clinical guidelines"
                          texts={[
                            "Reviewing patient consultations & vitals...",
                            "Checking active prescriptions & clinic SOPs...",
                            "Synthesizing grounded clinical insights...",
                          ]}
                          interval={2000}
                        />
                      </div>
                    ) : m.status === "error" ? (
                      <div
                        role="alert"
                        className="rounded-lg border border-destructive/20 bg-destructive/10 p-3.5 text-xs text-destructive space-y-2"
                      >
                        <div className="flex items-start gap-2">
                          <AlertCircle className="size-4 shrink-0 mt-0.5" />
                          <p className="font-medium leading-relaxed">{m.text}</p>
                        </div>
                        {m.query && (
                          <div className="pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => handleRetry(m.query)}
                              className="h-7 text-xs border-destructive/30 hover:bg-destructive/10 text-destructive"
                            >
                              <RotateCcw className="size-3 mr-1" />
                              Retry
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        {/* Timeline Metadata Summary Bar */}
                        {m.timelineMetadata && (
                          <div
                            aria-label="Analyzed Patient Records"
                            className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground border border-border/60 mb-2.5 font-medium"
                          >
                            <Activity className="size-3.5 text-primary shrink-0" />
                            <span className="text-foreground font-semibold">Analyzed Records:</span>
                            <span>Consultations: {m.timelineMetadata.consultationsCount}</span>
                            <span>•</span>
                            <span>Vitals: {m.timelineMetadata.vitalsCount}</span>
                            <span>•</span>
                            <span>Prescriptions: {m.timelineMetadata.prescriptionsCount}</span>
                            {m.timelineMetadata.truncated && (
                              <Badge
                                variant="outline"
                                className="text-[10px] font-semibold border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10 ml-auto"
                              >
                                History Truncated
                              </Badge>
                            )}
                          </div>
                        )}

                        {/* Formatted Markdown Assistant Answer */}
                        <div className="prose prose-sm dark:prose-invert max-w-none break-words leading-relaxed text-foreground [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-xs [&_h1]:mt-3 [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:pl-5">
                          <ReactMarkdown>{m.text}</ReactMarkdown>
                        </div>

                        {/* HITL Action Controls (Sub-Stage 4.2) */}
                        {(onInsertClinicalNotes || onApplyPrescriptionDraft) && m.status === "done" && m.text && (
                          <div className="mt-3 pt-2.5 border-t border-border/50 flex flex-wrap items-center gap-2">
                            {onInsertClinicalNotes && (
                              insertedNotesMap[m.id] ? (
                                <Badge
                                  variant="secondary"
                                  className="text-xs bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30 gap-1 py-1 px-2.5 font-medium"
                                >
                                  <CheckCircle2 className="size-3" />
                                  Inserted into Notes
                                </Badge>
                              ) : (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    onInsertClinicalNotes(m.text);
                                    setInsertedNotesMap((prev) => ({ ...prev, [m.id]: true }));
                                  }}
                                  className="h-7 text-xs gap-1.5 border-primary/30 text-primary hover:bg-primary/10"
                                >
                                  <FileText className="size-3" />
                                  Insert into Clinical Notes
                                </Button>
                              )
                            )}

                            {onApplyPrescriptionDraft && (() => {
                              const drafts = extractPrescriptionDrafts(m.text);
                              if (drafts.length === 0) return null;

                              return appliedRxMap[m.id] ? (
                                <Badge
                                  variant="secondary"
                                  className="text-xs bg-purple-500/10 text-purple-700 dark:text-purple-400 border border-purple-500/30 gap-1 py-1 px-2.5 font-medium"
                                >
                                  <CheckCircle2 className="size-3" />
                                  Applied to Rx Draft
                                </Badge>
                              ) : (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    onApplyPrescriptionDraft(drafts);
                                    setAppliedRxMap((prev) => ({ ...prev, [m.id]: true }));
                                  }}
                                  className="h-7 text-xs gap-1.5 border-purple-500/30 text-purple-700 dark:text-purple-400 hover:bg-purple-500/10"
                                >
                                  <Pill className="size-3" />
                                  Apply Prescription Draft ({drafts.length})
                                </Button>
                              );
                            })()}
                          </div>
                        )}

                        {/* Clinical Citation Badges */}
                        {m.citations && m.citations.length > 0 && (
                          <div
                            aria-label="Clinical Citations"
                            className="mt-3.5 pt-3 border-t border-border/60 space-y-2"
                          >
                            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                              <Sparkles className="size-3.5 text-primary" />
                              <span>Clinical Citations ({m.citations.length})</span>
                            </div>
                            <div className="grid gap-2 sm:grid-cols-2">
                              {m.citations.map((c) => {
                                const isConsult = c.sourceType === "CONSULTATION";
                                const isVitals = c.sourceType === "VITALS";
                                const isRx = c.sourceType === "PRESCRIPTION";
                                const isKnowledge = c.sourceType === "KNOWLEDGE";

                                return (
                                  <div
                                    key={c.id}
                                    data-testid={`citation-${c.id}`}
                                    className={cn(
                                      "flex flex-col gap-1 rounded-md border p-2.5 text-xs shadow-2xs transition-colors",
                                      isConsult && "border-blue-500/30 bg-blue-500/5",
                                      isVitals && "border-emerald-500/30 bg-emerald-500/5",
                                      isRx && "border-purple-500/30 bg-purple-500/5",
                                      isKnowledge && "border-amber-500/30 bg-amber-500/5"
                                    )}
                                  >
                                    <div className="flex items-center justify-between gap-1.5">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        {isConsult && (
                                          <FileText
                                            aria-label="Consultation source"
                                            className="size-3.5 shrink-0 text-blue-600 dark:text-blue-400"
                                          />
                                        )}
                                        {isVitals && (
                                          <Activity
                                            aria-label="Vitals source"
                                            className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                                          />
                                        )}
                                        {isRx && (
                                          <Pill
                                            aria-label="Prescription source"
                                            className="size-3.5 shrink-0 text-purple-600 dark:text-purple-400"
                                          />
                                        )}
                                        {isKnowledge && (
                                          <BookOpen
                                            aria-label="Knowledge source"
                                            className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                                          />
                                        )}
                                        <span className="font-semibold text-foreground truncate">
                                          {c.label}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        <Badge
                                          variant="outline"
                                          className={cn(
                                            "text-[9px] font-mono px-1 py-0",
                                            isConsult && "border-blue-500/30 text-blue-700 dark:text-blue-300",
                                            isVitals && "border-emerald-500/30 text-emerald-700 dark:text-emerald-300",
                                            isRx && "border-purple-500/30 text-purple-700 dark:text-purple-300",
                                            isKnowledge && "border-amber-500/30 text-amber-700 dark:text-amber-300"
                                          )}
                                        >
                                          {c.sourceType}
                                        </Badge>
                                        {isKnowledge && c.similarity !== undefined && (
                                          <Badge variant="secondary" className="text-[9px] font-mono px-1 py-0">
                                            {Math.round(c.similarity * 100)}% match
                                          </Badge>
                                        )}
                                      </div>
                                    </div>
                                    {c.summary && (
                                      <p className="text-[11px] text-muted-foreground leading-normal line-clamp-2">
                                        {c.summary}
                                      </p>
                                    )}
                                    {c.sourceKey && (
                                      <span className="text-[9px] font-mono text-muted-foreground/80 truncate">
                                        {c.sourceKey}
                                      </span>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )
              )}
              <div ref={scrollRef} />
            </div>
          )}
        </ScrollArea>

        {/* Global Error Banner */}
        {errorBanner && (
          <div
            role="alert"
            className="mx-4 mb-2 flex items-center justify-between gap-2 rounded-md bg-destructive/10 border border-destructive/20 p-2.5 text-xs text-destructive"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="size-4 shrink-0" />
              <span className="leading-tight">{errorBanner}</span>
            </div>
            {lastFailedQuery && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => handleRetry(lastFailedQuery)}
                className="h-7 text-xs border-destructive/30 hover:bg-destructive/10 text-destructive shrink-0"
              >
                <RotateCcw className="size-3 mr-1" />
                Retry
              </Button>
            )}
          </div>
        )}

        {/* Bottom Input Controls */}
        <div className="border-t border-border bg-card/60 p-3 sm:p-4 backdrop-blur-xs space-y-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend(input);
            }}
            className="flex items-end gap-2"
          >
            <textarea
              ref={textareaRef}
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isLoading}
              placeholder="Ask about patient history, vitals, drug interactions, or clinic guidelines..."
              className="flex-1 max-h-32 min-h-[52px] resize-none rounded-md border border-input bg-background px-3 py-2 text-xs sm:text-sm text-foreground shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 leading-relaxed"
              aria-label="Clinical query input"
            />
            <Button
              type="submit"
              size="icon"
              disabled={isLoading || !input.trim()}
              className="size-9 shrink-0"
              aria-label="Send message"
            >
              <ArrowUp className="size-4" />
            </Button>
          </form>

          <p className="text-[10px] text-muted-foreground text-center">
            Grounded in patient consultations, vitals, and verified clinical SOPs. Queries consume clinic AI credits.
          </p>
        </div>
      </SheetContent>
    </Sheet>
  );
}
