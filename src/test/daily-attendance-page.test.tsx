import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, rootRouteId } from "@tanstack/react-router";
import { AttendanceAnalyticsView } from "@/components/careflow/attendance-analytics-view";
import { navigation, pageMetadata, roleForPath } from "@/lib/navigation";
import { decideAreaAccess, type UserAccess, type AccessMembership } from "@/lib/access";
import { routeTree } from "@/routeTree.gen";
import { CalendarCheck } from "lucide-react";

// Mock tanstack/react-start useServerFn
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: <T,>(fn: T): T => fn,
  };
});

const clinicId = "clinic-123";
const userId = "user-owner-1";

const mockClinicHours = {
  timezone: "Asia/Kolkata",
  open_time: "09:00",
  close_time: "18:00",
};

const mockDailyAttendance = {
  doctors: { total: 2, present: 1, absent: 1, unrecorded: 0 },
  staff: { total: 2, present: 1, absent: 0, unrecorded: 1 },
  doctorRows: [
    {
      id: "doc-1",
      user_id: "doc-user-1",
      display_name: "Rajesh Sharma",
      specialization: "Cardiology",
      status: "PRESENT" as const,
      reason: null,
      attendance_id: "att-1",
    },
    {
      id: "doc-2",
      user_id: "doc-user-2",
      display_name: "Priya Patel",
      specialization: "Pediatrics",
      status: "ABSENT" as const,
      reason: "Emergency leave",
      attendance_id: "att-2",
    },
  ],
  staffRows: [
    {
      id: "staff-1",
      user_id: "staff-user-1",
      display_name: "Anita Desai",
      status: "PRESENT" as const,
      reason: null,
      attendance_id: "att-3",
    },
    {
      id: "staff-2",
      user_id: "staff-user-2",
      display_name: "Suresh Kumar",
      status: "UNRECORDED" as const,
      reason: null,
      attendance_id: null,
    },
  ],
};

const mockAnalytics = {
  totalDays: 7,
  startDate: "2026-11-05",
  endDate: "2026-11-11",
  dailyTrends: [
    {
      date: "2026-11-11",
      doctorsPresent: 1,
      doctorsAbsent: 1,
      staffPresent: 1,
      staffAbsent: 0,
    },
    {
      date: "2026-11-10",
      doctorsPresent: 2,
      doctorsAbsent: 0,
      staffPresent: 2,
      staffAbsent: 0,
    },
  ],
  latestSummary: mockDailyAttendance,
};

vi.mock("@/lib/appointment-queries", () => ({
  clinicHoursQuery: vi.fn(() => ({
    queryKey: ["clinic-hours-mock"],
    queryFn: async () => mockClinicHours,
    initialData: mockClinicHours,
  })),
  affectedAppointmentsQuery: vi.fn(() => ({
    queryKey: ["affected-appointments-mock"],
    queryFn: async () => [],
    initialData: [],
  })),
}));

vi.mock("@/lib/attendance-queries", () => ({
  attendanceForDateQuery: vi.fn((_uid: string, _cid: string, _date?: string) => ({
    queryKey: ["attendance-date-mock", _uid, _cid, _date ?? "today"],
    queryFn: async () => mockDailyAttendance,
    initialData: mockDailyAttendance,
  })),
  attendanceAnalyticsQuery: vi.fn((_uid: string, _cid: string, range?: string) => ({
    queryKey: ["attendance-analytics-mock", _uid, _cid, range ?? "today"],
    queryFn: async () => mockAnalytics,
    initialData: mockAnalytics,
  })),
}));

vi.mock("@/lib/team-queries", () => ({
  doctorsQuery: vi.fn(() => ({
    queryKey: ["doctors-mock"],
    queryFn: async () => ({ rows: [], count: 0 }),
    initialData: { rows: [], count: 0 },
  })),
}));

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <AttendanceAnalyticsView userId={userId} clinicId={clinicId} />
    </QueryClientProvider>
  );
}

describe("Daily Attendance Dedicated Page Component", () => {
  it("renders page header, title, description, and action dialog button", async () => {
    renderPage();

    expect(await screen.findByText("Daily Attendance")).toBeInTheDocument();
    expect(
      screen.getByText("Daily presence, absence tracking, and team attendance records for doctors and staff.")
    ).toBeInTheDocument();
    // Mark absent action trigger button exists in page actions
    expect(screen.getAllByRole("button", { name: /mark absent/i }).length).toBeGreaterThan(0);
  });

  it("renders attendance overview statistics cards with accurate calculations", async () => {
    renderPage();

    expect(await screen.findByText("Doctors present")).toBeInTheDocument();
    expect(screen.getByText("Doctors absent")).toBeInTheDocument();
    expect(screen.getByText("Staff present")).toBeInTheDocument();
    expect(screen.getByText("Staff absent")).toBeInTheDocument();

    expect(screen.getByText("Out of 2 active doctors")).toBeInTheDocument();
    expect(screen.getByText("Out of 2 active staff members")).toBeInTheDocument();
    expect(screen.getByText("All doctor records accounted for")).toBeInTheDocument();
    expect(screen.getByText("1 unrecorded / not marked")).toBeInTheDocument();
  });

  it("renders date range filter tabs and switches to trend breakdown on 7d", async () => {
    renderPage();

    expect(await screen.findByRole("tab", { name: "Today" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Last 7 days" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Last 30 days" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Specific date" })).toBeInTheDocument();

    // Trigger tab switch using mouseDown for Radix UI Tabs
    const sevenDayTab = screen.getByRole("tab", { name: "Last 7 days" });
    fireEvent.mouseDown(sevenDayTab, { button: 0, ctrlKey: false });

    // Attendance trend breakdown card should now be visible
    expect(await screen.findByText("Attendance trend breakdown")).toBeInTheDocument();
    expect(screen.getByText("2026-11-11")).toBeInTheDocument();
    expect(screen.getByText("2026-11-10")).toBeInTheDocument();
  });

  it("renders doctor and staff attendance records with status indicators and action buttons", async () => {
    renderPage();

    // Doctor section
    expect(await screen.findByText("Doctor attendance")).toBeInTheDocument();
    expect(screen.getByText("Dr. Rajesh Sharma")).toBeInTheDocument();
    expect(screen.getByText(/Cardiology/)).toBeInTheDocument();
    expect(screen.getByText("Dr. Priya Patel")).toBeInTheDocument();
    expect(screen.getByText(/Emergency leave/)).toBeInTheDocument();

    // Staff section
    expect(screen.getByText("Staff attendance")).toBeInTheDocument();
    expect(screen.getByText("Anita Desai")).toBeInTheDocument();
    expect(screen.getByText("Suresh Kumar")).toBeInTheDocument();

    // Status badges
    expect(screen.getAllByText("Present").length).toBe(2);
    expect(screen.getByText("Absent")).toBeInTheDocument();
    expect(screen.getByText("Not marked")).toBeInTheDocument();

    // Record / Correct buttons
    expect(screen.getByRole("button", { name: "Record" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Correct" }).length).toBe(3);
  });

  it("filters doctor and staff rows in real time using the search input", async () => {
    renderPage();

    const searchInput = await screen.findByRole("searchbox", { name: /filter attendance roster/i });
    expect(searchInput).toBeInTheDocument();

    // Filter by Priya
    fireEvent.change(searchInput, { target: { value: "Priya" } });

    expect(screen.getByText("Dr. Priya Patel")).toBeInTheDocument();
    expect(screen.queryByText("Dr. Rajesh Sharma")).not.toBeInTheDocument();
    expect(screen.getByText(/No staff members matching "Priya"/)).toBeInTheDocument();

    // Clear search
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(screen.getByText("Dr. Rajesh Sharma")).toBeInTheDocument();
    expect(screen.getByText("Anita Desai")).toBeInTheDocument();
  });
});

describe("Clinic Owner Navigation & Routing Integration", () => {
  it("includes Daily Attendance in navigation.OWNER with correct path and icon", () => {
    const ownerNav = navigation.OWNER;
    const attendanceItem = ownerNav.find((item) => item.path === "/clinic/attendance");

    expect(attendanceItem).toBeDefined();
    expect(attendanceItem?.title).toBe("Daily Attendance");
    expect(attendanceItem?.path).toBe("/clinic/attendance");
    expect(attendanceItem?.icon).toBe(CalendarCheck);
    expect(attendanceItem?.group).toBe("Workspace");
  });

  it("does not include /clinic/attendance in DOCTOR, STAFF, PATIENT, or PLATFORM_ADMIN navigation", () => {
    const nonOwnerRoles = ["DOCTOR", "STAFF", "PATIENT", "PLATFORM_ADMIN"] as const;

    for (const role of nonOwnerRoles) {
      const paths = navigation[role].map((item) => item.path);
      expect(paths).not.toContain("/clinic/attendance");
    }
  });

  it("resolves roleForPath('/clinic/attendance') to OWNER", () => {
    expect(roleForPath("/clinic/attendance")).toBe("OWNER");
  });

  it("provides accurate pageMetadata for Daily Attendance", () => {
    const meta = pageMetadata("Daily Attendance", "OWNER");
    expect(meta.meta[0]?.title).toBe("Daily Attendance · Clinic owner — CAREFLOW AI");
    expect(meta.meta[1]?.content).toBe("CAREFLOW AI clinic owner daily attendance workspace.");
  });

  it("matches /clinic/attendance route in generated TanStack routeTree", () => {
    const router = createRouter({
      routeTree,
      context: { queryClient: new QueryClient() },
    });

    const matches = router.matchRoutes("/clinic/attendance");
    expect(matches.at(-1)?.routeId).not.toBe(rootRouteId);
    expect(matches.at(-1)?.routeId).toBe("/_authenticated/clinic/attendance");
  });
});

describe("Access Control & Security Isolation", () => {
  const createAccess = (role: "OWNER" | "DOCTOR" | "STAFF" | "PATIENT", clinicId: string): UserAccess => ({
    userId: "test-user-id",
    email: "user@careflow.test",
    profile: {
      id: "test-user-id",
      display_name: "Test User",
      platform_role: "USER",
      status: "ACTIVE",
    },
    memberships: [
      {
        id: "mem-1",
        clinic_id: clinicId,
        role,
        status: "ACTIVE",
        clinic: {
          id: clinicId,
          name: "Test Clinic",
          display_name: "Test Clinic Display",
          status: "ACTIVE",
        },
      },
    ],
  });

  it("allows active OWNER to enter OWNER area", () => {
    const ownerAccess = createAccess("OWNER", "clinic-1");
    const decision = decideAreaAccess(ownerAccess, "OWNER", "clinic-1");

    expect(decision.kind).toBe("allow");
    if (decision.kind === "allow") {
      expect(decision.membership?.clinic_id).toBe("clinic-1");
      expect(decision.membership?.role).toBe("OWNER");
    }
  });

  it("denies DOCTOR, STAFF, and PATIENT roles from entering the OWNER area", () => {
    const doctorAccess = createAccess("DOCTOR", "clinic-1");
    const staffAccess = createAccess("STAFF", "clinic-1");
    const patientAccess = createAccess("PATIENT", "clinic-1");

    expect(decideAreaAccess(doctorAccess, "OWNER", "clinic-1").kind).toBe("denied");
    expect(decideAreaAccess(staffAccess, "OWNER", "clinic-1").kind).toBe("denied");
    expect(decideAreaAccess(patientAccess, "OWNER", "clinic-1").kind).toBe("denied");
  });

  it("denies user without membership in the clinic from entering", () => {
    const emptyAccess: UserAccess = {
      userId: "stranger-id",
      email: "stranger@careflow.test",
      profile: { id: "stranger-id", display_name: "Stranger", platform_role: "USER", status: "ACTIVE" },
      memberships: [],
    };

    expect(decideAreaAccess(emptyAccess, "OWNER", "clinic-1").kind).toBe("denied");
  });
});
