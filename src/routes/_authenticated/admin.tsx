import * as React from "react";
import { createFileRoute } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { AreaError, AreaLayout, AreaPending } from "@/components/careflow/area-layout";
import { guardArea } from "@/lib/access";
import { Button } from "@/components/ui/button";
import {
  AdminAiAssistant,
  AdminAiCopilotContext,
  useAdminAiCopilot,
  type AdminAiCopilotContextValue,
} from "@/components/careflow/admin-ai-assistant";

export { useAdminAiCopilot, AdminAiCopilotContext };

// Navigation guard only: the database's row-level security remains the authorization boundary.
export const Route = createFileRoute("/_authenticated/admin")({
  beforeLoad: ({ context, location }) => guardArea("PLATFORM_ADMIN", context, location.href),
  pendingComponent: AreaPending,
  errorComponent: AreaError,
  component: Layout,
});

function Layout() {
  const { access, membership } = Route.useRouteContext();
  const [open, setOpen] = React.useState(false);
  const [initialPrompt, setInitialPrompt] = React.useState<string | undefined>(undefined);

  const openCopilot = React.useCallback((prompt?: string | undefined) => {
    if (prompt && prompt.trim()) {
      setInitialPrompt(prompt.trim());
    } else {
      setInitialPrompt(undefined);
    }
    setOpen(true);
  }, []);

  const closeCopilot = React.useCallback(() => {
    setOpen(false);
    setInitialPrompt(undefined);
  }, []);

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setInitialPrompt(undefined);
    }
  }, []);

  const contextValue = React.useMemo<AdminAiCopilotContextValue>(
    () => ({
      isOpen: open,
      openCopilot,
      closeCopilot,
    }),
    [open, openCopilot, closeCopilot]
  );

  return (
    <AdminAiCopilotContext.Provider value={contextValue}>
      <AreaLayout
        role="PLATFORM_ADMIN"
        access={access}
        membership={membership}
        headerActions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => openCopilot()}
            className="h-8 gap-1.5 border-primary/30 bg-primary/5 text-primary hover:bg-primary/10 hover:text-primary shadow-2xs font-medium text-xs cursor-pointer"
            aria-label="Open Governance Co-Pilot"
          >
            <ShieldCheck className="size-3.5 text-primary" />
            <span className="hidden sm:inline">Governance Co-Pilot</span>
            <span className="sm:hidden">Co-Pilot</span>
          </Button>
        }
      />
      <AdminAiAssistant
        open={open}
        onOpenChange={handleOpenChange}
        initialPrompt={initialPrompt}
      />
    </AdminAiCopilotContext.Provider>
  );
}
