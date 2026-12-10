import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ClinicOwnerDashboardView } from "@/components/careflow/clinic-owner-dashboard-view";
import { DoctorQueueView } from "@/components/careflow/doctor-queue-view";
import { resolvePostLoginDestination, decideAreaAccess, type UserAccess } from "@/lib/access";
import { callNextPatient, transitionQueueEntry, assertClinicMemberWithRoles } from "@/lib/appointments.server";
import {
  transitionClinicQueue,
  callNextClinicPatient,
  consultClinicPatient,
} from "@/lib/appointments.functions";
import { inviteClinicMember } from "@/lib/team.functions";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

// Setup matchMedia mock for jsdom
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

// Mock @tanstack/react-router
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useRouterState: () => ({ location: { pathname: "/clinic/dashboard" } }),
}));

// Mock @tanstack/react-start
const mockTransitionFn = vi.fn();
const mockCallNextFn = vi.fn();
const mockConsultFn = vi.fn();
const mockInviteMemberFn = vi.fn();

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === transitionClinicQueue) {
        return mockTransitionFn;
      }
      if (fn === callNextClinicPatient) {
        return mockCallNextFn;
      }
      if (fn === consultClinicPatient) {
        return mockConsultFn;
      }
      if (fn === inviteClinicMember) {
        return mockInviteMemberFn;
      }
      return fn;
    },
  };
});

// Mock queries
vi.mock("@/lib/appointment-queries", () => ({
  clinicHoursQuery: () => ({
    queryKey: ["clinic-hours"],
    queryFn: async () => ({ timezone: "Asia/Kolkata" }),
  }),
  appointmentsQuery: () => ({
    queryKey: ["appointments"],
    queryFn: async () => ({ count: 0, rows: [] }),
  }),
  queueEntriesQuery: () => ({
    queryKey: ["queue-entries"],
    queryFn: async () => [
      {
        id: "queue-1",
        clinic_id: "clinic-1",
        doctor_profile_id: "doc-1",
        queue_number: 1,
        status: "WAITING",
        queue_date: "2026-11-29",
        patient: { first_name: "John", last_name: "Doe", patient_number: 101 },
        appointment: { scheduled_start: "2026-11-29T10:00:00Z", reason: "Checkup" },
      },
      {
        id: "queue-2",
        clinic_id: "clinic-1",
        doctor_profile_id: "doc-1",
        queue_number: 2,
        status: "WAITING",
        queue_date: "2026-11-29",
        patient: { first_name: "Alice", last_name: "Smith", patient_number: 102 },
        appointment: { scheduled_start: "2026-11-29T11:00:00Z", reason: "Follow-up" },
      },
    ],
  }),
  myDoctorProfileQuery: () => ({
    queryKey: ["my-doctor-profile"],
    queryFn: async () => ({ availability: {} }),
  }),
}));

vi.mock("@/lib/team-queries", () => ({
  doctorsQuery: () => ({
    queryKey: ["doctors"],
    queryFn: async () => ({ count: 2, rows: [] }),
  }),
  staffQuery: () => ({
    queryKey: ["staff"],
    queryFn: async () => ({ count: 3, rows: [] }),
  }),
}));

vi.mock("@/lib/patient-queries", () => ({
  patientsQuery: () => ({
    queryKey: ["patients"],
    queryFn: async () => ({ count: 25, rows: [] }),
  }),
}));

vi.mock("@/lib/clinical-queries", () => ({
  clinicInvoicesQuery: () => ({
    queryKey: ["invoices"],
    queryFn: async () => [],
  }),
}));

vi.mock("@/lib/plan-state", () => ({
  planStateQuery: () => ({
    queryKey: ["plan-state"],
    queryFn: async () => ({
      current: { type: "SUBSCRIPTION", status: "ACTIVE" },
    }),
  }),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/integrations/supabase/client", () => {
  interface MockRealtimeChannel {
    on: (...args: unknown[]) => MockRealtimeChannel;
    subscribe: () => Record<string, never>;
  }
  const channelObj: MockRealtimeChannel = {
    on: vi.fn().mockImplementation(() => channelObj),
    subscribe: vi.fn().mockReturnValue({}),
  };
  return {
    supabase: {
      channel: vi.fn().mockReturnValue(channelObj),
      removeChannel: vi.fn().mockResolvedValue(undefined),
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: { id: "u1" } }, error: null }),
      },
    },
  };
});

describe("Bug 1: Duplicate Add Doctor button on Clinic Owner Dashboard", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
  });

  it("renders only ONE Add/Invite Doctor button on Clinic Owner Dashboard", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <ClinicOwnerDashboardView userId="user-1" clinicId="clinic-1" />
      </QueryClientProvider>
    );

    // Wait for the overview heading and Active Plan status badge to render
    await waitFor(() => {
      expect(screen.getByText("Clinic overview")).toBeInTheDocument();
      expect(screen.getAllByText("Active Plan").length).toBeGreaterThanOrEqual(1);
    });

    // Verify exactly ONE "Invite doctor" button exists on the page (in Team Growth Banner)
    const inviteButtons = screen.getAllByRole("button", { name: /invite doctor/i });
    expect(inviteButtons).toHaveLength(1);

    // Verify it is inside the Clinic Team section with Attendance & View doctors links
    expect(screen.getByText("Clinic team")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /view doctors/i })).toBeInTheDocument();
  });

  it("the retained Invite doctor button functions and opens the invitation dialog", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <ClinicOwnerDashboardView userId="user-1" clinicId="clinic-1" />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /invite doctor/i })).toBeInTheDocument();
    });

    const inviteBtn = screen.getByRole("button", { name: /invite doctor/i });
    fireEvent.click(inviteBtn);

    // Dialog title should appear
    await waitFor(() => {
      expect(screen.getByText("Invite a team member")).toBeInTheDocument();
    });
  });
});

describe("Bug 2: Doctor Consultation Call Next Patient workflow", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
  });

  it("allows Doctor to call next eligible patient using the large Call Next Patient button", async () => {
    mockTransitionFn.mockResolvedValueOnce({
      id: "queue-1",
      queue_number: 1,
      status: "CALLED",
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DoctorQueueView userId="doc-user-1" clinicId="clinic-1" />
      </QueryClientProvider>
    );

    await waitFor(() => {
      const callNextBtn = screen.getByRole("button", { name: /call next patient/i });
      expect(callNextBtn).toBeInTheDocument();
      expect(callNextBtn).not.toBeDisabled();
    });

    const callNextBtn = screen.getByRole("button", { name: /call next patient/i });

    // Click large button
    fireEvent.click(callNextBtn);

    // Should call transitionFn for the earliest waiting patient (queue-1) with newStatus CALLED
    await waitFor(() => {
      expect(mockTransitionFn).toHaveBeenCalledWith({
        data: expect.objectContaining({
          clinicId: "clinic-1",
          queueEntryId: "queue-1",
          newStatus: "CALLED",
        }),
      });
    });
  });

  it("patient-row smaller Call button continues working as expected", async () => {
    mockTransitionFn.mockResolvedValueOnce({
      id: "queue-2",
      queue_number: 2,
      status: "CALLED",
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DoctorQueueView userId="doc-user-1" clinicId="clinic-1" />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("Waiting Patients (2)")).toBeInTheDocument();
      const rowCallButtons = screen.getAllByRole("button", { name: /^Call$/i });
      expect(rowCallButtons).toHaveLength(2);
      expect(rowCallButtons[1]).not.toBeDisabled();
    });

    // Find all small Call buttons in table rows
    const rowCallButtons = screen.getAllByRole("button", { name: /^Call$/i });

    // Click Call on the second patient row
    fireEvent.click(rowCallButtons[1]!);

    await waitFor(() => {
      expect(mockTransitionFn).toHaveBeenCalledWith({
        data: expect.objectContaining({
          clinicId: "clinic-1",
          queueEntryId: "queue-2",
          newStatus: "CALLED",
        }),
      });
    });
  });

  it("blocks unauthorized clinic access at the server function layer", async () => {
    // Mock DB where caller has no membership in clinic-unauthorized
    const mockDb = {
      from: vi.fn((table: string) => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => {
              if (table === "profiles") {
                return { data: { platform_role: "USER", status: "ACTIVE" }, error: null };
              }
              if (table === "clinic_members") {
                return { data: null, error: null }; // Not a member
              }
              return { data: null, error: null };
            }),
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            })),
          })),
        })),
      })),
      rpc: vi.fn(async (fn: string) => {
        if (fn === "clinic_is_operational") return { data: true, error: null };
        return { data: null, error: null };
      }),
    };

    await expect(
      assertClinicMemberWithRoles(mockDb as unknown as SupabaseClient<Database>, "doctor-1", "unauthorized-clinic", ["DOCTOR"])
    ).rejects.toThrow("Access is unavailable for this clinic.");
  });

  it("safely handles callNextPatient fallback when RPC throws 42501 access error", async () => {
    const queueEntry = {
      id: "q-next-1",
      clinic_id: "c1",
      doctor_profile_id: "d1",
      queue_number: 5,
      queue_date: "2026-11-29",
      status: "WAITING",
    };

    interface MockQueueQueryChain {
      select: () => MockQueueQueryChain;
      eq: () => MockQueueQueryChain;
      neq: () => MockQueueQueryChain;
      in: () => MockQueueQueryChain;
      order: () => MockQueueQueryChain;
      limit: () => MockQueueQueryChain;
      maybeSingle: () => Promise<{ data: unknown; error: null }>;
      single: () => Promise<{ data: typeof queueEntry; error: null }>;
      insert: () => Promise<{ data: null; error: null }>;
      update: () => MockQueueQueryChain;
    }

    const mockDb = {
      from: vi.fn((table: string) => {
        let hasIn = false;
        const chain: MockQueueQueryChain = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          neq: vi.fn(() => chain),
          in: vi.fn(() => {
            hasIn = true;
            return chain;
          }),
          order: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => {
            if (table === "clinic_hours") {
              return { data: { timezone: "UTC" }, error: null };
            }
            if (hasIn) {
              return { data: null, error: null }; // no active conflict
            }
            return { data: queueEntry, error: null };
          }),
          single: vi.fn(async () => ({ data: queueEntry, error: null })),
          insert: vi.fn(async () => ({ data: null, error: null })),
          update: vi.fn(() => chain),
        };
        return chain;
      }),
      rpc: vi.fn(async (rpcName: string) => {
        if (rpcName === "call_next_queue_patient") {
          // Simulates 42501 access error thrown by SQL RPC for doctor caller
          return {
            data: null,
            error: { code: "42501", message: "Access is unavailable for this clinic." },
          };
        }
        if (rpcName === "transition_queue_entry") {
          return {
            data: { ...queueEntry, status: "CALLED" },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
    };

    const res = await callNextPatient(mockDb as unknown as SupabaseClient<Database>, "user-doc-1", "c1", "d1", "2026-11-29");
    expect(res).toBeDefined();
    expect(res?.status).toBe("CALLED");
    expect(res?.id).toBe("q-next-1");
  });
});

describe("Bug 3: Doctor login and role-based redirect flow", () => {
  const makeAccess = (role: "OWNER" | "DOCTOR" | "STAFF" | "PATIENT", clinicId = "clinic-1"): UserAccess => ({
    userId: "user-test",
    email: "user@test.com",
    profile: {
      id: "user-test",
      display_name: "Test User",
      platform_role: "USER",
      status: "ACTIVE",
    },
    memberships: [
      {
        id: `mem-${role}`,
        clinic_id: clinicId,
        role,
        status: "ACTIVE",
        clinic: {
          id: clinicId,
          name: "Care Clinic",
          display_name: "Care Clinic",
          status: "ACTIVE",
        },
      },
    ],
  });

  it("automatically redirects doctor to doctor dashboard upon login", () => {
    const docAccess = makeAccess("DOCTOR");
    const target = resolvePostLoginDestination(docAccess);
    expect(target).toBe("/doctor/dashboard");
  });

  it("never sends doctor to clinic owner dashboard even if stale redirect parameter exists", () => {
    const docAccess = makeAccess("DOCTOR");
    // Stale redirect from previous session pointing to /clinic/dashboard
    const target = resolvePostLoginDestination(docAccess, "/clinic/dashboard");
    expect(target).toBe("/doctor/dashboard");
  });

  it("clinic owner login still redirects correctly to clinic dashboard", () => {
    const ownerAccess = makeAccess("OWNER");
    expect(resolvePostLoginDestination(ownerAccess)).toBe("/clinic/dashboard");
    expect(resolvePostLoginDestination(ownerAccess, "/clinic/doctors")).toBe("/clinic/doctors");
  });

  it("staff login still redirects correctly to staff dashboard", () => {
    const staffAccess = makeAccess("STAFF");
    expect(resolvePostLoginDestination(staffAccess)).toBe("/staff/dashboard");
  });

  it("platform admin and patient routing remain unaffected", () => {
    const adminAccess: UserAccess = {
      userId: "admin-1",
      email: "admin@test.com",
      profile: { id: "admin-1", display_name: "Admin", platform_role: "PLATFORM_ADMIN", status: "ACTIVE" },
      memberships: [],
    };
    expect(resolvePostLoginDestination(adminAccess)).toBe("/admin/dashboard");

    const patientAccess = makeAccess("PATIENT");
    expect(resolvePostLoginDestination(patientAccess)).toBe("/patient/dashboard");
  });

  it("unauthorized workspace access remains strictly blocked by decideAreaAccess", () => {
    const docAccess = makeAccess("DOCTOR");

    // Doctor attempting to access OWNER area -> denied
    expect(decideAreaAccess(docAccess, "OWNER", null).kind).toBe("denied");

    // Doctor attempting to access PLATFORM_ADMIN area -> denied
    expect(decideAreaAccess(docAccess, "PLATFORM_ADMIN", null).kind).toBe("denied");

    // Doctor attempting to access STAFF area -> denied
    expect(decideAreaAccess(docAccess, "STAFF", null).kind).toBe("denied");

    // Doctor accessing DOCTOR area -> allow
    expect(decideAreaAccess(docAccess, "DOCTOR", null).kind).toBe("allow");
  });
});
