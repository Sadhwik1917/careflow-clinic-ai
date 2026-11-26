/**
 * Super Admin AI Assistant Drawer Component (Phase-2 Sub-Stage 2.2).
 *
 * Responsive, accessible slide-over AI co-pilot drawer for Platform Super Admins.
 * Connects to the unmetered adminRagSearch server function to answer platform governance,
 * clinic verification, subscription tier limits, and compliance questions grounded in
 * the CONFIDENTIAL vector store.
 */

import * as React from "react";
import { useServerFn } from "@tanstack/react-start";
import ReactMarkdown from "react-markdown";
import {
  AlertCircle,
  ArrowUp,
  BookOpen,
  RotateCcw,
  Scale,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

import { adminRagSearch } from "@/lib/assistant.server";
import type { AdminRagSearchInput, AdminRagSearchOutput } from "@/lib/assistant.server";
import type { RagPassage } from "@/lib/rag";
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
// 1. Governance Preset Quick-Prompts
// ---------------------------------------------------------------------------

export const GOVERNANCE_PRESET_PROMPTS = [
  "Summarize clinic verification & 6-month reverification rules",
  "Explain subscription tier AI credit limits & throttling",
  "Review platform RLS boundaries & RBAC security policies",
  "What are the platform system audit & logging guidelines?",
] as const;

export type GovernancePresetPrompt = (typeof GOVERNANCE_PRESET_PROMPTS)[number];

// ---------------------------------------------------------------------------
// 2. Types & Interfaces
// ---------------------------------------------------------------------------

export interface AdminAiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  sources?: RagPassage[] | undefined;
  status?: "pending" | "done" | "error" | undefined;
  error?: string | undefined;
  query?: string | undefined;
}

export interface AdminAiAssistantProps {
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  trigger?: React.ReactNode | undefined;
  initialPrompt?: string | undefined;
  searchFn?: ((input: { data: AdminRagSearchInput }) => Promise<AdminRagSearchOutput>) | undefined;
}

export interface AdminAiCopilotContextValue {
  isOpen: boolean;
  openCopilot: (prompt?: string | undefined) => void;
  closeCopilot: () => void;
}

export const AdminAiCopilotContext = React.createContext<AdminAiCopilotContextValue | null>(null);

export function useAdminAiCopilot(): AdminAiCopilotContextValue {
  const ctx = React.useContext(AdminAiCopilotContext);
  return (
    ctx ?? {
      isOpen: false,
      openCopilot: () => {},
      closeCopilot: () => {},
    }
  );
}

// ---------------------------------------------------------------------------
// 3. Error Formatter
// ---------------------------------------------------------------------------

function formatAdminAiError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (msg.includes("NOT_AUTHORISED")) {
    return "You are not authorized to query the confidential governance knowledge base. Super Admin role required.";
  }
  if (msg.includes("AI_RATE_LIMITED")) {
    return "The AI assistant is temporarily rate-limited. Please wait a moment and retry.";
  }
  if (msg.includes("AI_UNAVAILABLE")) {
    return "The AI assistant is temporarily unavailable. Please retry shortly.";
  }
  if (msg.includes("INVALID_INPUT")) {
    return "The query was invalid or empty. Please check your question.";
  }
  return msg || "An unexpected error occurred while querying the governance assistant.";
}

// ---------------------------------------------------------------------------
// 4. Main Component: AdminAiAssistant
// ---------------------------------------------------------------------------

export function AdminAiAssistant({
  open,
  onOpenChange,
  trigger,
  initialPrompt,
  searchFn,
}: AdminAiAssistantProps) {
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

  // Server function for admin RAG search
  const defaultSearch = useServerFn(adminRagSearch);
  const executeSearch = searchFn ?? defaultSearch;

  // Chat thread state
  const [messages, setMessages] = React.useState<AdminAiMessage[]>([]);
  const [input, setInput] = React.useState("");
  const [isLoading, setIsLoading] = React.useState(false);
  const [errorBanner, setErrorBanner] = React.useState<string | null>(null);
  const [lastFailedQuery, setLastFailedQuery] = React.useState<string | null>(null);

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const initialPromptProcessedRef = React.useRef<string | null>(null);

  // Scroll to bottom when messages update
  React.useEffect(() => {
    if (scrollRef.current?.scrollIntoView) {
      scrollRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isLoading]);

  // Execute a query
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
        const response = await executeSearch({
          data: {
            queryText: q,
            matchCount: 5,
            similarityThreshold: 0.0,
          },
        });

        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  text: response.answer,
                  sources: response.sources,
                  status: "done",
                }
              : m
          )
        );
      } catch (err) {
        const formattedError = formatAdminAiError(err);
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
        aria-describedby="admin-copilot-desc"
      >
        {/* Header */}
        <SheetHeader className="p-4 sm:p-5 border-b border-border bg-card/60 backdrop-blur-xs flex flex-row items-center justify-between space-y-0 text-left">
          <div className="flex flex-col gap-1 pr-6">
            <div className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-md bg-primary/10 text-primary">
                <ShieldCheck className="size-4" aria-hidden="true" />
              </span>
              <SheetTitle className="text-base sm:text-lg font-bold text-foreground">
                Platform Governance Co-Pilot
              </SheetTitle>
            </div>
            <SheetDescription id="admin-copilot-desc" className="text-xs text-muted-foreground">
              Super Admin confidential knowledge search & compliance advisory
            </SheetDescription>
            <div className="flex items-center gap-1.5 mt-1">
              <Badge
                variant="outline"
                className="text-[10px] font-bold tracking-wider uppercase border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10"
              >
                CONFIDENTIAL
              </Badge>
              <Badge variant="secondary" className="text-[10px] font-medium">
                Unmetered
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

        {/* Message Thread Body */}
        <ScrollArea className="flex-1 p-4 sm:p-5 overflow-y-auto">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-center space-y-4">
              <span className="flex size-12 items-center justify-center rounded-full bg-secondary text-primary">
                <Scale className="size-6" aria-hidden="true" />
              </span>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">
                  CareFlow Governance Intelligence
                </h3>
                <p className="max-w-sm text-xs text-muted-foreground">
                  Query platform policies, clinic verification rules, subscription limits, and system
                  audit protocols grounded in the 3072-dimension vector store.
                </p>
              </div>

              {/* Governance Quick-Prompt Shortcuts */}
              <div className="w-full max-w-md pt-3 text-left space-y-2">
                <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
                  <Sparkles className="size-3 text-primary" />
                  Preset Governance Inquiries
                </p>
                <div className="grid gap-2">
                  {GOVERNANCE_PRESET_PROMPTS.map((prompt) => (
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
                          label="AI Co-Pilot is retrieving and synthesizing governance policies"
                          texts={[
                            "Searching confidential governance store...",
                            "Consulting verification & compliance playbooks...",
                            "Synthesizing grounded policy response...",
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
                        <div className="prose prose-sm dark:prose-invert max-w-none break-words leading-relaxed text-foreground [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-xs [&_h1]:mt-3 [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:pl-5">
                          <ReactMarkdown>{m.text}</ReactMarkdown>
                        </div>

                        {/* Grounded Policy Citation Badges */}
                        {m.sources && m.sources.length > 0 && (
                          <div
                            aria-label="Policy Citations"
                            className="mt-3.5 pt-3 border-t border-border/60 space-y-2"
                          >
                            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                              <BookOpen className="size-3.5 text-primary" />
                              <span>Policy Citations ({m.sources.length})</span>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              {m.sources.map((s, idx) => (
                                <div
                                  key={s.chunkId || `${s.sourceKey}-${idx}`}
                                  className="inline-flex flex-col gap-0.5 rounded-md border border-border bg-card/80 p-2 text-xs shadow-2xs max-w-full"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-semibold text-foreground truncate max-w-[260px]">
                                      {s.title}
                                    </span>
                                    <Badge
                                      variant="secondary"
                                      className="text-[10px] font-mono shrink-0 px-1.5 py-0"
                                    >
                                      {Math.round(s.similarity * 100)}% match
                                    </Badge>
                                  </div>
                                  <span className="text-[10px] text-muted-foreground font-mono truncate">
                                    {s.sourceKey}
                                  </span>
                                </div>
                              ))}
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
              placeholder="Ask about clinic verification, subscription tiers, compliance policies..."
              className="flex-1 max-h-32 min-h-[52px] resize-none rounded-md border border-input bg-background px-3 py-2 text-xs sm:text-sm text-foreground shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 leading-relaxed"
              aria-label="Governance query input"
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
            Responses are grounded in platform governance documents (CONFIDENTIAL domain). Queries
            are strictly unmetered.
          </p>
        </div>
      </SheetContent>
    </Sheet>
  );
}
