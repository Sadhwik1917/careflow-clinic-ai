import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdminDashboard } from "@/components/careflow/admin-dashboard";
import { AreaLayout } from "@/components/careflow/area-layout";
import {
  AdminAiAssistant,
  AdminAiCopilotContext,
  type AdminAiCopilotContextValue,
} from "@/components/careflow/admin-ai-assistant";
import { Button } from "@/components/ui/button";
import { ShieldCheck } from "lucide-react";
import type { UserAccess } from "@/lib/access";

if (typeof window !== "undefined") {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.Element.prototype.scrollIntoView = vi.fn();
}
if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
  });
}

// Mock @tanstack/react-start
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: (fn: any) => fn,
  };
});

// Mock @tanstack/react-router
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => () => {},
  useRouterState: ({ select }: { select: (s: any) => any }) =>
    select({ location: { pathname: "/admin/dashboard" } }),
  Outlet: () => <div data-testid="outlet-content">Admin Outlet Content</div>,
}));

vi.mock("@/lib/auth", () => ({ useSignOut: () => async () => {} }));
vi.mock("@/components/careflow/notification-bell", () => ({
  NotificationBell: () => <button type="button" aria-label="Notifications" />,
}));

const mockAccess: UserAccess = {
  userId: "admin-super-id",
  email: "admin@careflow.ai",
  profile: {
    id: "admin-super-id",
    display_name: "Super Administrator",
    platform_role: "PLATFORM_ADMIN",
    status: "ACTIVE",
  },
  memberships: [],
};

const createTestQueryClient = (pendingReviews = 3) => {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
    },
  });

  qc.setQueryData(["admin-verifications", "stats"], {
    clinics: 18,
    subscriptions: 14,
    users: 62,
    pending: pendingReviews,
  });

  qc.setQueryData(["admin-verifications", "clinics"], [
    {
      id: "clinic-1",
      name: "City Care Clinic",
      display_name: "City Care Health",
      clinic_code: "CCC01",
      city: "Bangalore",
      state: "KA",
      created_at: new Date().toISOString(),
      verification: "APPROVED",
      subscription: { status: "ACTIVE", plan: "Max AI" },
    },
  ]);

  qc.setQueryData(["admin-verifications", "activity"], []);

  return qc;
};

/** Test harness mimicking Layout in src/routes/_authenticated/admin.tsx */
function AdminLayoutTestHarness({
  initialOpen = false,
  children,
  searchFn,
}: {
  initialOpen?: boolean;
  children?: React.ReactNode;
  searchFn?: any;
}) {
  const [open, setOpen] = React.useState(initialOpen);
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
        access={mockAccess}
        membership={null}
        headerActions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => openCopilot()}
            className="h-8 gap-1.5 border-primary/30 bg-primary/5 text-primary"
            aria-label="Open Governance Co-Pilot"
          >
            <ShieldCheck className="size-3.5 text-primary" />
            <span>Governance Co-Pilot</span>
          </Button>
        }
      />
      {children}
      <AdminAiAssistant
        open={open}
        onOpenChange={handleOpenChange}
        initialPrompt={initialPrompt}
        searchFn={searchFn}
      />
    </AdminAiCopilotContext.Provider>
  );
}

describe("Sub-Stage 2.3: Super Admin Layout & Quick-Prompt Integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("1. Admin layout header renders 'Governance Co-Pilot' button and opens AdminAiAssistant drawer on click", async () => {
    const qc = createTestQueryClient();

    render(
      <QueryClientProvider client={qc}>
        <AdminLayoutTestHarness />
      </QueryClientProvider>
    );

    // Header co-pilot trigger is visible
    const copilotBtn = screen.getByRole("button", { name: /governance co-pilot/i });
    expect(copilotBtn).toBeDefined();

    // Drawer is initially closed
    expect(screen.queryByText("Platform Governance Co-Pilot")).toBeNull();

    // Click header trigger button
    fireEvent.click(copilotBtn);

    // Drawer is now open with header, badges, and welcome quick prompts
    await waitFor(() => {
      expect(screen.getByText("Platform Governance Co-Pilot")).toBeDefined();
      expect(screen.getByText("CONFIDENTIAL")).toBeDefined();
      expect(screen.getByText("Unmetered")).toBeDefined();
    });
  });

  it("2. Dashboard quick-action buttons invoke onOpenGovernancePrompt with expected contextual prompts", () => {
    const qc = createTestQueryClient(3);
    const mockOpenPrompt = vi.fn();

    render(
      <QueryClientProvider client={qc}>
        <AdminDashboard onOpenGovernancePrompt={mockOpenPrompt} />
      </QueryClientProvider>
    );

    // Verify Governance AI Quick Actions card header
    expect(screen.getByText("Governance AI Quick Actions")).toBeDefined();

    // 1. Verify Clinic Compliance Rules (with aggregated pending review count 3)
    const verifyRulesBtn = screen.getByRole("button", { name: /verify clinic compliance rules/i });
    expect(verifyRulesBtn).toBeDefined();
    fireEvent.click(verifyRulesBtn);

    expect(mockOpenPrompt).toHaveBeenCalledWith(
      "We currently have 3 pending clinic verifications. Summarize the verification approval checklist and 6-month reverification rules."
    );

    // 2. Audit Subscription AI Quotas
    const subQuotasBtn = screen.getByRole("button", { name: /audit subscription ai quotas/i });
    expect(subQuotasBtn).toBeDefined();
    fireEvent.click(subQuotasBtn);

    expect(mockOpenPrompt).toHaveBeenCalledWith(
      "Explain Starter, Professional, and Max AI subscription tier limits, AI credit quotas, and throttling rules."
    );

    // 3. Review Platform RBAC & RLS
    const rbacBtn = screen.getByRole("button", { name: /review platform rbac & rls/i });
    expect(rbacBtn).toBeDefined();
    fireEvent.click(rbacBtn);

    expect(mockOpenPrompt).toHaveBeenCalledWith(
      "Review platform RLS boundaries, RBAC security roles, confidential vector store isolation, and immutable audit logging policies."
    );
  });

  it("3. Dashboard quick-action button opens AdminAiAssistant drawer and passes prompt in integrated layout", async () => {
    const qc = createTestQueryClient(5);
    const mockSearch = vi.fn(async ({ data }: any) => {
      return {
        answer: "Verification review requirements for the 5 pending clinics.",
        sources: [
          {
            chunkId: "c1",
            sourceKey: "governance/clinic-verification-policy",
            title: "Clinic Verification Policy",
            content: "Checklist criteria.",
            similarity: 0.95,
            domain: "CONFIDENTIAL",
          },
        ],
        domain: "CONFIDENTIAL",
      };
    });

    render(
      <QueryClientProvider client={qc}>
        <AdminLayoutTestHarness searchFn={mockSearch}>
          <AdminDashboard />
        </AdminLayoutTestHarness>
      </QueryClientProvider>
    );

    // Drawer is initially closed
    expect(screen.queryByText("Platform Governance Co-Pilot")).toBeNull();

    // Click dashboard quick-action button
    const verifyRulesBtn = screen.getByRole("button", { name: /verify clinic compliance rules/i });
    fireEvent.click(verifyRulesBtn);

    // Verify drawer opens and auto-executes search with non-PHI aggregated metric
    await waitFor(() => {
      expect(screen.getByText("Platform Governance Co-Pilot")).toBeDefined();
      expect(mockSearch).toHaveBeenCalledWith({
        data: expect.objectContaining({
          queryText:
            "We currently have 5 pending clinic verifications. Summarize the verification approval checklist and 6-month reverification rules.",
        }),
      });
    });

    // Verify synthesized response is rendered inside the drawer
    await waitFor(() => {
      expect(
        screen.getByText("Verification review requirements for the 5 pending clinics.")
      ).toBeDefined();
      expect(screen.getByText("Clinic Verification Policy")).toBeDefined();
    });
  });

  it("4. Existing AdminDashboard KPI metrics and sections render without regression", () => {
    const qc = createTestQueryClient(4);

    render(
      <QueryClientProvider client={qc}>
        <AdminDashboard />
      </QueryClientProvider>
    );

    // KPI Cards & Labels
    expect(screen.getByText("Platform overview")).toBeDefined();
    expect(screen.getAllByText("Clinics").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Clinics: 18")).toBeDefined();
    expect(screen.getAllByText("Subscriptions").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Subscriptions: 14")).toBeDefined();
    expect(screen.getByText("Users")).toBeDefined();
    expect(screen.getByLabelText("Users: 62")).toBeDefined();
    expect(screen.getByText("Pending reviews")).toBeDefined();
    expect(screen.getByLabelText("Pending reviews: 4")).toBeDefined();

    // Sections
    expect(screen.getByText("City Care Health")).toBeDefined();
    expect(screen.getByText("Platform activity")).toBeDefined();
    expect(screen.getByText("Workspace")).toBeDefined();
  });
});
