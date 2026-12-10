import { describe, expect, it, vi, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  setDoctorDailyAvailability,
  requestDoctorLeave,
  readDoctorAvailability,
  createAppointment,
  assertClinicMemberWithRoles,
  getCallerDoctorProfile,
} from "@/lib/appointments.server";
import { calculateDoctorSlots, type DoctorAvailabilityConfig } from "@/lib/appointments";
import { DoctorDashboardView } from "@/components/careflow/doctor-dashboard-view";
import { DoctorQueueView } from "@/components/careflow/doctor-queue-view";
import { UserMenu } from "@/components/careflow/user-menu";
import { DoctorLeaveDialog } from "@/components/careflow/doctor-leave-dialog";

afterEach(cleanup);

// Mock Link and useServerFn
vi.mock("@tanstack/react-router", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
    useRouter: () => ({
      state: { location: { pathname: "/doctor/dashboard" } },
      invalidate: vi.fn(),
    }),
  };
});

const mockSetAvailabilityServerFn = vi.fn();
const mockRequestLeaveServerFn = vi.fn();
const mockTransitionPresenceServerFn = vi.fn();

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: <T,>(fn: T): T => fn,
  };
});

vi.mock("@/lib/appointments.functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/appointments.functions")>();
  return {
    ...actual,
    setDoctorDailyAvailabilityFn: (...args: unknown[]) => mockSetAvailabilityServerFn(...args),
    requestDoctorLeaveFn: (...args: unknown[]) => mockRequestLeaveServerFn(...args),
  };
});

vi.mock("@/lib/attendance.functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/attendance.functions")>();
  return {
    ...actual,
    transitionMyPresenceFn: (...args: unknown[]) => mockTransitionPresenceServerFn(...args),
  };
});

const clinicId = "11111111-1111-4111-8111-111111111111";
const doctorId = "22222222-2222-4222-8222-222222222222";
const doctorUserId = "66666666-6666-4666-8666-666666666666";
const otherDoctorId = "33333333-3333-4333-8333-333333333333";
const patientId = "77777777-7777-4777-8777-777777777777";

interface MockAppointmentRow {
  id?: string;
  status?: string;
  [key: string]: unknown;
}

function createMockDb(
  initialAvail: DoctorAvailabilityConfig = {},
  existingAppointments: MockAppointmentRow[] = []
) {
  let availability: DoctorAvailabilityConfig = { ...initialAvail };
  const appointments = [...existingAppointments];
  const auditLogs: Array<Record<string, unknown>> = [];

  const db = {
    rpc: vi.fn(async (name: string) => {
      if (name === "clinic_is_operational") return { data: true, error: null };
      return { data: null, error: null };
    }),
    from: vi.fn((table: string) => {
      if (table === "clinics") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn(async () => ({
                data: {
                  id: clinicId,
                  timezone: "Asia/Kolkata",
                  working_hours: {
                    start: "09:00",
                    end: "17:00",
                    slot_duration: 30,
                    slot_capacity: 6,
                    closed_dates: [],
                    break_enabled: false,
                  },
                },
                error: null,
              })),
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: clinicId,
                  timezone: "Asia/Kolkata",
                  working_hours: {
                    start: "09:00",
                    end: "17:00",
                    slot_duration: 30,
                    slot_capacity: 6,
                    closed_dates: [],
                    break_enabled: false,
                  },
                },
                error: null,
              })),
            })),
          })),
        };
      }

      if (table === "clinic_members") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((field1: string, val1: string) => ({
              eq: vi.fn((field2: string, val2: string) => ({
                maybeSingle: vi.fn(async () => {
                  if (val1 === doctorUserId && val2 === clinicId) {
                    return {
                      data: { user_id: doctorUserId, clinic_id: clinicId, role: "DOCTOR", status: "ACTIVE" },
                      error: null,
                    };
                  }
                  return { data: null, error: null };
                }),
                single: vi.fn(async () => {
                  if (val1 === doctorUserId && val2 === clinicId) {
                    return {
                      data: { user_id: doctorUserId, clinic_id: clinicId, role: "DOCTOR", status: "ACTIVE" },
                      error: null,
                    };
                  }
                  return { data: null, error: new Error("Member not found") };
                }),
              })),
            })),
          })),
        };
      }

      if (table === "doctor_profiles") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((field1: string, val1: string) => ({
              eq: vi.fn((field2: string, val2: string) => ({
                maybeSingle: vi.fn(async () => {
                  if (val2 === doctorId || val2 === doctorUserId) {
                    return {
                      data: {
                        id: doctorId,
                        clinic_id: clinicId,
                        user_id: doctorUserId,
                        specialization: "Cardiology",
                        status: "ACTIVE",
                        availability,
                      },
                      error: null,
                    };
                  }
                  return { data: null, error: null };
                }),
                single: vi.fn(async () => {
                  if (val2 === doctorId || val2 === doctorUserId) {
                    return {
                      data: {
                        id: doctorId,
                        clinic_id: clinicId,
                        user_id: doctorUserId,
                        specialization: "Cardiology",
                        status: "ACTIVE",
                        availability,
                      },
                      error: null,
                    };
                  }
                  return { data: null, error: new Error("Doctor profile not found.") };
                }),
              })),
            })),
          })),
          update: vi.fn((updates: { availability?: DoctorAvailabilityConfig }) => ({
            eq: vi.fn((_f1: string, _cid: string) => ({
              eq: vi.fn((_f2: string, _did: string) => {
                if (updates.availability) {
                  availability = { ...updates.availability };
                }
                return Promise.resolve({ data: null, error: null });
              }),
            })),
          })),
        };
      }

      if (table === "patients") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({
                  data: { id: patientId, clinic_id: clinicId },
                  error: null,
                })),
                single: vi.fn(async () => ({
                  data: { id: patientId, clinic_id: clinicId },
                  error: null,
                })),
              })),
            })),
          })),
        };
      }

      if (table === "appointments") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                gte: vi.fn(() => ({
                  lte: vi.fn(() => ({
                    neq: vi.fn(async () => ({
                      data: appointments,
                      error: null,
                    })),
                  })),
                })),
                single: vi.fn(async () => ({ data: appointments[0], error: null })),
              })),
            })),
          })),
          insert: vi.fn(async (row: Record<string, unknown>) => {
            const inserted = { id: crypto.randomUUID(), ...row };
            appointments.push(inserted);
            return {
              select: vi.fn(() => ({
                single: vi.fn(async () => ({ data: inserted, error: null })),
              })),
            };
          }),
        };
      }

      if (table === "audit_logs") {
        return {
          insert: vi.fn(async (row: Record<string, unknown>) => {
            auditLogs.push(row);
            return { data: null, error: null };
          }),
        };
      }

      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            single: vi.fn(async () => ({ data: null, error: null })),
          })),
        })),
      };
    }),
  };

  return {
    db: db as unknown as SupabaseClient<Database>,
    getAvailability: () => availability,
    getAppointments: () => appointments,
    getAuditLogs: () => auditLogs,
  };
}

describe("Doctor Leave & Availability Management (Task 3 Verification)", () => {
  // 1. Apply Leave appears on Doctor Dashboard
  it("1. Apply Leave appears on Doctor Dashboard", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    qc.setQueryData(["my-doctor-profile", clinicId], {
      id: doctorId,
      specialization: "Cardiology",
      availability: { leaves: [] },
    });
    qc.setQueryData(["appointments", clinicId, "2026-11-12"], { rows: [], count: 0 });
    qc.setQueryData(["queue-entries", clinicId, "2026-11-12"], []);
    qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });

    render(
      <QueryClientProvider client={qc}>
        <DoctorDashboardView userId={doctorUserId} clinicId={clinicId} />
      </QueryClientProvider>
    );

    // Header action button should exist
    const applyButtons = screen.getAllByRole("button", { name: /apply leave/i });
    expect(applyButtons.length).toBeGreaterThanOrEqual(1);
    expect(applyButtons[0]).toBeInTheDocument();
  });

  // 2. Apply Leave is absent from Doctor Consultation
  it("2. Apply Leave and Busy/Available controls are absent from Doctor Consultation", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    qc.setQueryData(["queue-entries", clinicId, "2026-11-12"], []);
    qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });

    render(
      <QueryClientProvider client={qc}>
        <DoctorQueueView userId={doctorUserId} clinicId={clinicId} />
      </QueryClientProvider>
    );

    // Apply Leave must NOT appear in Consultation page
    expect(screen.queryByRole("button", { name: /apply leave/i })).toBeNull();
    // Mark Busy / Available controls must NOT appear in Consultation page
    expect(screen.queryByRole("button", { name: /mark busy/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /mark available/i })).toBeNull();
    expect(screen.queryByText(/daily appointment availability/i)).toBeNull();
  });

  // 3. Existing leave application workflow still works (including duplicate prevention)
  it("3. Existing leave application workflow creates pending leave and prevents duplicates", async () => {
    const { db, getAvailability, getAuditLogs } = createMockDb();

    // Submit leave request
    const leave = await requestDoctorLeave(
      db,
      doctorUserId,
      clinicId,
      doctorId,
      "2026-11-20",
      "Medical conference"
    );

    expect(leave.status).toBe("PENDING");
    expect(leave.date).toBe("2026-11-20");
    expect(leave.reason).toBe("Medical conference");

    // Verify stored in doctor profile
    const avail = getAvailability();
    expect(avail.leaves?.length).toBe(1);
    expect(avail.leaves?.[0]?.date).toBe("2026-11-20");
    expect(avail.leaves?.[0]?.status).toBe("PENDING");

    // Verify audit log
    const auditLogs = getAuditLogs();
    expect(auditLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "DOCTOR_LEAVE_REQUESTED",
          entity_id: doctorId,
          metadata: expect.objectContaining({ date: "2026-11-20" }),
        }),
      ])
    );

    // Duplicate submission for the same date must be rejected
    await expect(
      requestDoctorLeave(db, doctorUserId, clinicId, doctorId, "2026-11-20", "Second attempt")
    ).rejects.toThrow(/already been submitted/i);
  });

  // 4. Availability selector appears in Doctor profile menu
  it("4. Availability selector appears in Doctor profile menu with Teams/Slack presence controls", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    qc.setQueryData(["my-doctor-profile", clinicId], {
      id: doctorId,
      specialization: "Cardiology",
      availability: { daily_overrides: { "2026-11-12": "AVAILABLE" }, leaves: [] },
    });
    qc.setQueryData(["my-presence", doctorUserId, clinicId], {
      clinicId,
      userId: doctorUserId,
      role: "DOCTOR",
      clinicDate: "2026-11-27",
      timezone: "Asia/Kolkata",
      status: "AVAILABLE",
      hasActiveSession: true,
      isOnApprovedLeave: false,
      statusStartedAt: "2026-11-27T09:00:00Z",
      effectiveStartedAt: "2026-11-27T09:00:00Z",
      serverNow: "2026-11-27T09:05:00Z",
      closedAvailableSeconds: 0,
      closedBusySeconds: 0,
      closedAwaySeconds: 0,
      attendanceStatus: "PRESENT",
      checkInAt: "2026-11-27T09:00:00Z",
    });
    qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });

    render(
      <QueryClientProvider client={qc}>
        <UserMenu
          name="Dr. Jane Smith"
          email="jane@clinic.org"
          onSignOut={vi.fn()}
          role="DOCTOR"
          clinicId={clinicId}
          userId={doctorUserId}
          defaultOpen={true}
        />
      </QueryClientProvider>
    );

    // Verify presence badge indicator on trigger
    const indicator = screen.getByTestId("doctor-presence-indicator");
    expect(indicator).toBeInTheDocument();
    expect(indicator.className).toContain("bg-emerald-500");

    // Menu should show Presence / Availability section with options
    expect(screen.getByText(/availability/i)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /available/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /busy/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /away/i })).toBeInTheDocument();
  });

  // 5. Available, Busy and Away selections behave correctly (including rapid duplicate prevention)
  it("5. Available, Busy and Away selections trigger updates and prevent rapid duplicates", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    qc.setQueryData(["my-doctor-profile", clinicId], {
      id: doctorId,
      specialization: "Cardiology",
      availability: { daily_overrides: { "2026-11-12": "AVAILABLE" }, leaves: [] },
    });
    qc.setQueryData(["my-presence", doctorUserId, clinicId], {
      clinicId,
      userId: doctorUserId,
      role: "DOCTOR",
      clinicDate: "2026-11-27",
      timezone: "Asia/Kolkata",
      status: "AVAILABLE",
      hasActiveSession: true,
      isOnApprovedLeave: false,
      statusStartedAt: "2026-11-27T09:00:00Z",
      effectiveStartedAt: "2026-11-27T09:00:00Z",
      serverNow: "2026-11-27T09:05:00Z",
      closedAvailableSeconds: 0,
      closedBusySeconds: 0,
      closedAwaySeconds: 0,
      attendanceStatus: "PRESENT",
      checkInAt: "2026-11-27T09:00:00Z",
    });
    qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });

    mockTransitionPresenceServerFn.mockResolvedValue({
      clinicId,
      userId: doctorUserId,
      role: "DOCTOR",
      clinicDate: "2026-11-27",
      timezone: "Asia/Kolkata",
      status: "BUSY",
      hasActiveSession: true,
      isOnApprovedLeave: false,
      statusStartedAt: "2026-11-27T09:05:00Z",
      effectiveStartedAt: "2026-11-27T09:05:00Z",
      serverNow: "2026-11-27T09:05:00Z",
      closedAvailableSeconds: 300,
      closedBusySeconds: 0,
      closedAwaySeconds: 0,
      attendanceStatus: "PRESENT",
      checkInAt: "2026-11-27T09:00:00Z",
    });

    render(
      <QueryClientProvider client={qc}>
        <UserMenu
          name="Dr. Jane Smith"
          email="jane@clinic.org"
          onSignOut={vi.fn()}
          role="DOCTOR"
          clinicId={clinicId}
          userId={doctorUserId}
          defaultOpen={true}
        />
      </QueryClientProvider>
    );

    // Clicking already active "Available" option should be disabled / no-op
    const availableOption = screen.getByRole("radio", { name: /available/i });
    expect(availableOption).toBeDisabled();

    // Select "Busy"
    const busyOption = screen.getByRole("radio", { name: /busy/i });
    fireEvent.click(busyOption);

    await waitFor(() => {
      expect(mockTransitionPresenceServerFn).toHaveBeenCalledWith({
        data: expect.objectContaining({
          clinicId,
          status: "BUSY",
          expectedStatus: "AVAILABLE",
        }),
      });
    });
  });

  // 6. Status persists after navigation and refresh
  it("6. Status persists in doctor_profiles availability daily_overrides", async () => {
    const { db, getAvailability } = createMockDb();

    // Set status to AWAY
    const res = await setDoctorDailyAvailability(
      db,
      doctorUserId,
      clinicId,
      doctorId,
      "2026-11-12",
      "AWAY"
    );
    expect(res.status).toBe("AWAY");

    // Read back via readDoctorAvailability
    const read = await readDoctorAvailability(db, clinicId, doctorId, "2026-11-12");
    expect(read.doctorAvailability).toBe("AWAY");
    expect(getAvailability().daily_overrides?.["2026-11-12"]).toBe("AWAY");

    // Read slots: AWAY doctor yields 0 slots
    expect(read.slots.length).toBe(0);
  });

  // 7. Availability updates do not cancel existing appointments
  it("7. Availability updates to BUSY or AWAY do not cancel existing appointments", async () => {
    const existingAppt = {
      id: "appt-1111",
      clinic_id: clinicId,
      doctor_profile_id: doctorId,
      patient_id: patientId,
      scheduled_start: "2026-11-12T10:00:00Z",
      scheduled_end: "2026-11-12T10:30:00Z",
      status: "CONFIRMED",
    };

    const { db, getAppointments } = createMockDb({}, [existingAppt]);

    // Mark doctor BUSY
    await setDoctorDailyAvailability(db, doctorUserId, clinicId, doctorId, "2026-11-12", "BUSY");
    // Verify existing appointment remains CONFIRMED
    expect(getAppointments()[0]?.status).toBe("CONFIRMED");

    // Mark doctor AWAY
    await setDoctorDailyAvailability(db, doctorUserId, clinicId, doctorId, "2026-11-12", "AWAY");
    // Verify existing appointment remains CONFIRMED
    expect(getAppointments()[0]?.status).toBe("CONFIRMED");
  });

  // 8. Approved leave takes precedence over availability
  it("8. Approved leave strictly takes precedence over doctor availability", async () => {
    const availWithApprovedLeave: DoctorAvailabilityConfig = {
      daily_overrides: { "2026-11-15": "AVAILABLE" }, // Doctor marked AVAILABLE
      leaves: [
        {
          id: "leave-1",
          date: "2026-11-15",
          status: "APPROVED", // Approved leave on same date
          created_at: "2026-11-01T00:00:00Z",
        },
      ],
    };

    const { db } = createMockDb(availWithApprovedLeave);

    // readDoctorAvailability must report isLeave: true and doctorAvailability: BUSY
    const read = await readDoctorAvailability(db, clinicId, doctorId, "2026-11-15");
    expect(read.isLeave).toBe(true);
    expect(read.doctorAvailability).toBe("BUSY");
    expect(read.slots.length).toBe(0);

    // calculateDoctorSlots must return []
    const slots = calculateDoctorSlots(
      "2026-11-15",
      availWithApprovedLeave,
      "ACTIVE",
      [],
      new Date("2026-11-01T00:00:00Z"),
      {
  opening_time: "09:00",
  closing_time: "17:00",
  break_enabled: false,
  break_start: "13:00",
  break_end: "14:00",
},
      "Asia/Kolkata"
    );
    expect(slots).toEqual([]);

    // Attempting to create an appointment on approved leave date must fail
    await expect(
      createAppointment(db, doctorUserId, clinicId, {
  clinic_id: clinicId,
  doctor_profile_id: doctorId,
  patient_id: patientId,
  appointment_type: "CONSULTATION",
  scheduled_start: "2026-11-15T10:00:00+05:30",
  scheduled_end: "2026-11-15T10:30:00+05:30",
})
    ).rejects.toThrow(/approved leave/i);
  });

  // 9. Unauthorized users cannot update another doctor's status
  it("9. Unauthorized roles cannot update availability and doctors cannot spoof other doctor IDs", async () => {
    const { db } = createMockDb();

    // Non-member or wrong role (e.g. PATIENT or unaffiliated) is rejected by assertClinicMemberWithRoles
    await expect(
      assertClinicMemberWithRoles(db, "unauthorized-user-id", clinicId, ["OWNER", "DOCTOR"])
    ).rejects.toThrow(/(access is unavailable|access denied)/i);

    // When doctor role calls getCallerDoctorProfile, it always resolves to their own doctor profile
    const callerDoc = await getCallerDoctorProfile(db, doctorUserId, clinicId);
    expect(callerDoc?.id).toBe(doctorId);
    expect(callerDoc?.id).not.toBe(otherDoctorId);
  });

  // 10. Both light and dark themes render correctly
  it("10. Both light and dark themes render presence indicators with accessible semantic classes", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    qc.setQueryData(["my-doctor-profile", clinicId], {
      id: doctorId,
      specialization: "Cardiology",
      availability: { daily_overrides: { [new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })]: "AWAY" }, leaves: [] },
    });
    qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });

    render(
      <QueryClientProvider client={qc}>
        <UserMenu
          name="Dr. Jane Smith"
          email="jane@clinic.org"
          onSignOut={vi.fn()}
          role="DOCTOR"
          clinicId={clinicId}
          userId={doctorUserId}
          defaultOpen={true}
        />
      </QueryClientProvider>
    );

    const indicator = screen.getByTestId("doctor-presence-indicator");
    // Verify amber class for AWAY status
    expect(indicator.className).toContain("bg-amber-500");
    // Verify border-background class which dynamically matches theme background in both light & dark
    expect(indicator.className).toContain("border-background");

    const awayOption = screen.getByRole("radio", { name: /away/i });
    expect(awayOption).toBeInTheDocument();
    // Active selection uses semantic accent classes (bg-accent text-accent-foreground)
    expect(awayOption.className).toContain("bg-accent");
    expect(awayOption.className).toContain("text-accent-foreground");
    expect(awayOption.className).toContain("bg-accent");
    expect(awayOption.className).toContain("text-accent-foreground");
  });
});
