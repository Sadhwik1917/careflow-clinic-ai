import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  computePresenceDurations,
  formatDurationHMS,
  isValidPresenceTransition,
  type PresenceStatus,
} from "@/lib/attendance";
import {
  readMyPresenceSummary,
  readTeamPresenceOverview,
  splitIntervalByClinicDate,
  transitionMyPresence,
} from "@/lib/attendance.server";
import { clinicLocalToUtc, getClinicLocalDate } from "@/lib/appointments";
import { UserMenu } from "@/components/careflow/user-menu";
import { DoctorDashboardView } from "@/components/careflow/doctor-dashboard-view";
import { ReceptionistDashboardView } from "@/components/careflow/receptionist-dashboard-view";
import { ClinicOwnerDashboardView } from "@/components/careflow/clinic-owner-dashboard-view";
import { StatusBadge } from "@/components/careflow/feedback";

afterEach(cleanup);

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

const mockTransitionPresenceServerFn = vi.fn();

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  return {
    ...actual,
    useServerFn: <T,>(fn: T): T => fn,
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
const otherClinicId = "99999999-9999-4999-8999-999999999999";
const ownerUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const doctorUserId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const doctorProfileId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const staffUserId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const staffMemberId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const strangerUserId = "ffffffff-ffff-4fff-8fff-ffffffffffff";

interface PresenceDbOptions {
  timezone?: string;
  nowMs?: number;
  initialPresence?: Array<{
    clinic_id: string;
    user_id: string;
    role: "DOCTOR" | "STAFF";
    status: PresenceStatus;
    status_started_at: string;
    clinic_date: string;
  }>;
  initialIntervals?: Array<{
    clinic_id: string;
    user_id: string;
    role: "DOCTOR" | "STAFF";
    clinic_date: string;
    status: PresenceStatus;
    started_at: string;
    ended_at: string;
    duration_seconds: number;
  }>;
  initialAttendance?: Array<{
    id: string;
    clinic_id: string;
    user_id: string;
    role: "DOCTOR" | "STAFF";
    date: string;
    status: "PRESENT" | "ABSENT";
    reason: string | null;
    recorded_by: string;
    check_in_at: string | null;
  }>;
  doctorLeaves?: Array<{ id: string; date: string; status: "PENDING" | "APPROVED" | "REJECTED" }>;
}

/**
 * Simulates Postgres RLS + transition_member_presence RPC behavior in memory,
 * including server timestamps, atomic lock behavior, midnight splitting,
 * and automatic first-Available attendance recording.
 */
function makePresenceTestDb(options: PresenceDbOptions = {}) {
  const timezone = options.timezone ?? "Asia/Kolkata";
  let nowMs = options.nowMs ?? Date.parse("2026-11-27T04:00:00.000Z"); // 09:30 IST
  const presenceRows = [...(options.initialPresence ?? [])];
  const intervalRows = [...(options.initialIntervals ?? [])];
  const attendanceRows = [...(options.initialAttendance ?? [])];
  const auditLogs: Array<{
    clinic_id: string;
    user_id: string;
    action: string;
    entity_type: string;
    entity_id: string;
    metadata: Record<string, unknown>;
  }> = [];
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const doctorAvailability: {
    daily_overrides: Record<string, PresenceStatus>;
    leaves: Array<{ id: string; date: string; status: "PENDING" | "APPROVED" | "REJECTED" }>;
  } = {
    daily_overrides: {},
    leaves: options.doctorLeaves ?? [],
  };

  const advanceClockSeconds = (secs: number) => {
    nowMs += secs * 1000;
  };

  const getRoleForUser = (cid: string, uid: string): "OWNER" | "DOCTOR" | "STAFF" | null => {
    if (cid !== clinicId) return null;
    if (uid === ownerUserId) return "OWNER";
    if (uid === doctorUserId) return "DOCTOR";
    if (uid === staffUserId) return "STAFF";
    return null;
  };

  const createClientForCaller = (callerId: string) => {
    const db = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn === "clinic_is_operational") {
          return { data: args["p_clinic"] === clinicId, error: null };
        }
        if (fn === "clinic_member_names") {
          return {
            data: [
              { user_id: doctorUserId, display_name: "Aarthi Reddy" },
              { user_id: staffUserId, display_name: "Ramesh Kumar" },
            ],
            error: null,
          };
        }
        if (fn === "transition_member_presence") {
          rpcCalls.push({ fn, args: { ...args } });
          const pClinicId = String(args["p_clinic_id"]);
          const pNewStatus = String(args["p_new_status"]) as PresenceStatus;
          const pExpected = args["p_expected_status"] ? String(args["p_expected_status"]) : null;

          const role = getRoleForUser(pClinicId, callerId);
          if (role !== "DOCTOR" && role !== "STAFF") {
            return { data: null, error: { message: "Only active doctors and staff of this clinic can update presence." } };
          }

          const nowIso = new Date(nowMs).toISOString();
          const clinicDate = getClinicLocalDate(new Date(nowMs), timezone);

          if (
            role === "DOCTOR" &&
            (doctorAvailability.leaves ?? []).some(
              (l: { date?: string; status?: string }) =>
                l.date === clinicDate && l.status === "APPROVED"
            )
          ) {
            return {
              data: null,
              error: { message: "Approved leave is active for today and takes precedence over daily presence." },
            };
          }

          const prevIdx = presenceRows.findIndex(
            (r) => r.clinic_id === pClinicId && r.user_id === callerId
          );
          const prev = prevIdx >= 0 ? presenceRows[prevIdx]! : null;
          // Every new clinic day defaults to AWAY regardless of yesterday's status
          const effectivePrev: PresenceStatus =
            prev && prev.clinic_date === clinicDate ? prev.status : "AWAY";

          if (pExpected && pExpected !== effectivePrev) {
            return {
              data: null,
              error: { message: "Presence status changed concurrently. Please retry." },
            };
          }

          if (pNewStatus === effectivePrev) {
            return {
              data: null,
              error: { message: `Presence status is already ${pNewStatus}.` },
            };
          }

          if (effectivePrev === "AWAY" && pNewStatus !== "AVAILABLE") {
            return {
              data: null,
              error: { message: "Switch to Available first before changing to Busy." },
            };
          }

          if (prev) {
            let closeAtIso = nowIso;
            if (prev.clinic_date < clinicDate) {
              const [py, pm, pd] = prev.clinic_date.split("-").map(Number);
              const nextDate = new Date(Date.UTC(py!, pm! - 1, pd! + 1))
                .toISOString()
                .slice(0, 10);
              const prevMidnightMs = clinicLocalToUtc(nextDate, "00:00", timezone).getTime();
              closeAtIso = new Date(Math.min(nowMs, prevMidnightMs)).toISOString();

              const segs = splitIntervalByClinicDate(prev.status_started_at, closeAtIso, timezone);
              for (const seg of segs) {
                intervalRows.push({
                  clinic_id: pClinicId,
                  user_id: callerId,
                  role,
                  clinic_date: seg.clinicDate,
                  status: prev.status,
                  started_at: seg.startedAt,
                  ended_at: seg.endedAt,
                  duration_seconds: seg.durationSeconds,
                });
              }

              // Close initial Away interval for today from clinic-local midnight to nowIso
              const todayMidnightIso = clinicLocalToUtc(clinicDate, "00:00", timezone).toISOString();
              const todaySegs = splitIntervalByClinicDate(todayMidnightIso, nowIso, timezone);
              for (const seg of todaySegs) {
                intervalRows.push({
                  clinic_id: pClinicId,
                  user_id: callerId,
                  role,
                  clinic_date: seg.clinicDate,
                  status: "AWAY",
                  started_at: seg.startedAt,
                  ended_at: seg.endedAt,
                  duration_seconds: seg.durationSeconds,
                });
              }
            } else {
              const segs = splitIntervalByClinicDate(prev.status_started_at, closeAtIso, timezone);
              for (const seg of segs) {
                intervalRows.push({
                  clinic_id: pClinicId,
                  user_id: callerId,
                  role,
                  clinic_date: seg.clinicDate,
                  status: prev.status,
                  started_at: seg.startedAt,
                  ended_at: seg.endedAt,
                  duration_seconds: seg.durationSeconds,
                });
              }
            }
            presenceRows[prevIdx] = {
              clinic_id: pClinicId,
              user_id: callerId,
              role,
              status: pNewStatus,
              status_started_at: nowIso,
              clinic_date: clinicDate,
            };
          } else {
            // First-time presence: close initial Away interval for today from clinic-local midnight to nowIso
            const todayMidnightIso = clinicLocalToUtc(clinicDate, "00:00", timezone).toISOString();
            const todaySegs = splitIntervalByClinicDate(todayMidnightIso, nowIso, timezone);
            for (const seg of todaySegs) {
              intervalRows.push({
                clinic_id: pClinicId,
                user_id: callerId,
                role,
                clinic_date: seg.clinicDate,
                status: "AWAY",
                started_at: seg.startedAt,
                ended_at: seg.endedAt,
                duration_seconds: seg.durationSeconds,
              });
            }

            presenceRows.push({
              clinic_id: pClinicId,
              user_id: callerId,
              role,
              status: pNewStatus,
              status_started_at: nowIso,
              clinic_date: clinicDate,
            });
          }

          // Auto-mark Present on AWAY -> AVAILABLE (even if owner previously marked ABSENT; audit trail preserved)
          if (effectivePrev === "AWAY" && pNewStatus === "AVAILABLE") {
            const existingAtt = attendanceRows.find(
              (a) => a.clinic_id === pClinicId && a.user_id === callerId && a.date === clinicDate
            );
            if (!existingAtt) {
              const createdAtt = {
                id: `att-${attendanceRows.length + 1}`,
                clinic_id: pClinicId,
                user_id: callerId,
                role,
                date: clinicDate,
                status: "PRESENT" as const,
                reason: null,
                recorded_by: callerId,
                check_in_at: nowIso,
              };
              attendanceRows.push(createdAtt);
              auditLogs.push({
                clinic_id: pClinicId,
                user_id: callerId,
                action: "ATTENDANCE_RECORDED",
                entity_type: "clinic_attendance",
                entity_id: createdAtt.id,
                metadata: {
                  target_user_id: callerId,
                  role,
                  date: clinicDate,
                  status: "PRESENT",
                  previous_status: null,
                  check_in_at: nowIso,
                  source: "PRESENCE_CHECK_IN",
                  is_correction: false,
                },
              });
            } else if (existingAtt.status === "ABSENT") {
              const prevReason = existingAtt.reason;
              const prevRecordedBy = existingAtt.recorded_by;
              existingAtt.status = "PRESENT";
              existingAtt.reason = null;
              existingAtt.recorded_by = callerId;
              existingAtt.check_in_at = existingAtt.check_in_at ?? nowIso;

              auditLogs.push({
                clinic_id: pClinicId,
                user_id: callerId,
                action: "ATTENDANCE_CORRECTED",
                entity_type: "clinic_attendance",
                entity_id: existingAtt.id,
                metadata: {
                  target_user_id: callerId,
                  role,
                  date: clinicDate,
                  status: "PRESENT",
                  previous_status: "ABSENT",
                  previous_reason: prevReason,
                  previous_recorded_by: prevRecordedBy,
                  check_in_at: existingAtt.check_in_at,
                  source: "PRESENCE_CHECK_IN",
                  is_correction: true,
                },
              });
            } else if (!existingAtt.check_in_at) {
              existingAtt.check_in_at = nowIso;
            }
          }

          if (role === "DOCTOR") {
            doctorAvailability.daily_overrides[clinicDate] = pNewStatus;
          }

          const att = attendanceRows.find(
            (a) => a.clinic_id === pClinicId && a.user_id === callerId && a.date === clinicDate
          );
          const todayIntervals = intervalRows.filter(
            (i) => i.clinic_id === pClinicId && i.user_id === callerId && i.clinic_date === clinicDate
          );
          const sum = (st: PresenceStatus) =>
            todayIntervals.filter((i) => i.status === st).reduce((s, i) => s + i.duration_seconds, 0);

          return {
            data: {
              clinic_id: pClinicId,
              user_id: callerId,
              role,
              clinic_date: clinicDate,
              timezone,
              status: pNewStatus,
              previous_status: effectivePrev,
              status_started_at: nowIso,
              effective_started_at: nowIso,
              server_now: nowIso,
              available_seconds: sum("AVAILABLE"),
              busy_seconds: sum("BUSY"),
              away_seconds: sum("AWAY"),
              attendance_status: att?.status ?? "UNRECORDED",
              check_in_at: att?.check_in_at ?? null,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
      from: (table: string) => {
        const filters: Record<string, unknown> = {};
        interface MockPresenceQueryBuilder {
          select: ReturnType<typeof vi.fn>;
          eq: ReturnType<typeof vi.fn>;
          in: ReturnType<typeof vi.fn>;
          maybeSingle: ReturnType<typeof vi.fn>;
          then: (resolve: (val: { data: unknown; error: null }) => void) => void;
        }
        const builder: MockPresenceQueryBuilder = {
          select: vi.fn(() => builder),
          eq: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return builder;
          }),
          in: vi.fn(() => builder),
          maybeSingle: vi.fn(async () => {
            if (table === "profiles") {
              const uid = String(filters["id"]);
              if (uid === strangerUserId) return { data: null, error: null };
              return { data: { id: uid, platform_role: "USER", status: "ACTIVE" }, error: null };
            }
            if (table === "clinics") {
              return { data: { id: clinicId, timezone, working_hours: {} }, error: null };
            }
            if (table === "clinic_members") {
              const cid = String(filters["clinic_id"]);
              const uid = String(filters["user_id"]);
              const role = getRoleForUser(cid, uid);
              return { data: role ? { id: "m-1", role, status: "ACTIVE" } : null, error: null };
            }
            if (table === "doctor_profiles") {
              if (filters["clinic_id"] !== clinicId) return { data: null, error: null };
              return {
                data: {
                  id: doctorProfileId,
                  clinic_id: clinicId,
                  user_id: doctorUserId,
                  specialization: "Cardiology",
                  status: "ACTIVE",
                  availability: doctorAvailability,
                },
                error: null,
              };
            }
            if (table === "clinic_member_presence") {
              const cid = String(filters["clinic_id"]);
              const uid = String(filters["user_id"]);
              const found = presenceRows.find((r) => r.clinic_id === cid && r.user_id === uid);
              return { data: found ? { ...found } : null, error: null };
            }
            if (table === "clinic_attendance") {
              const cid = String(filters["clinic_id"]);
              const uid = String(filters["user_id"]);
              const d = String(filters["date"]);
              const found = attendanceRows.find(
                (r) => r.clinic_id === cid && r.user_id === uid && r.date === d
              );
              return { data: found ? { ...found } : null, error: null };
            }
            return { data: null, error: null };
          }),
          then: (resolve: (val: { data: unknown; error: null }) => void) => {
            if (table === "clinic_presence_intervals") {
              const res = intervalRows.filter(
                (r) =>
                  r.clinic_id === filters["clinic_id"] &&
                  (!filters["user_id"] || r.user_id === filters["user_id"]) &&
                  (!filters["clinic_date"] || r.clinic_date === filters["clinic_date"])
              );
              resolve({ data: res, error: null });
              return;
            }
            if (table === "clinic_member_presence") {
              const res = presenceRows.filter((r) => r.clinic_id === filters["clinic_id"]);
              resolve({ data: res, error: null });
              return;
            }
            if (table === "clinic_attendance") {
              const res = attendanceRows.filter(
                (r) =>
                  r.clinic_id === filters["clinic_id"] &&
                  (!filters["date"] || r.date === filters["date"])
              );
              resolve({ data: res, error: null });
              return;
            }
            if (table === "doctor_profiles") {
              resolve({
                data:
                  filters["clinic_id"] === clinicId
                    ? [
                        {
                          id: doctorProfileId,
                          user_id: doctorUserId,
                          specialization: "Cardiology",
                          status: "ACTIVE",
                          availability: doctorAvailability,
                        },
                      ]
                    : [],
                error: null,
              });
              return;
            }
            if (table === "clinic_members") {
              resolve({
                data:
                  filters["clinic_id"] === clinicId
                    ? [{ id: staffMemberId, user_id: staffUserId, role: "STAFF", status: "ACTIVE" }]
                    : [],
                error: null,
              });
              return;
            }
            resolve({ data: [], error: null });
          },
        };
        return builder;
      },
    };
    return db as unknown as SupabaseClient<Database>;
  };

  return {
    createClientForCaller,
    advanceClockSeconds,
    getNowMs: () => nowMs,
    presenceRows,
    intervalRows,
    attendanceRows,
    auditLogs,
    rpcCalls,
    doctorAvailability,
  };
}

describe("CAREFLOW AI — Live Presence, Time Tracking & Attendance Enhancements", () => {
  describe("1. Duration Formatting, Transitions & Midnight Splitting", () => {
    it("formats seconds into HH:MM:SS reliably", () => {
      expect(formatDurationHMS(0)).toBe("00:00:00");
      expect(formatDurationHMS(59)).toBe("00:00:59");
      expect(formatDurationHMS(65)).toBe("00:01:05");
      expect(formatDurationHMS(3661)).toBe("01:01:01");
      expect(formatDurationHMS(-12)).toBe("00:00:00");
    });

    it("enforces valid presence transitions only", () => {
      expect(isValidPresenceTransition("AWAY", "AVAILABLE")).toBe(true);
      expect(isValidPresenceTransition("AVAILABLE", "BUSY")).toBe(true);
      expect(isValidPresenceTransition("BUSY", "AVAILABLE")).toBe(true);
      expect(isValidPresenceTransition("AVAILABLE", "AWAY")).toBe(true);
      expect(isValidPresenceTransition("BUSY", "AWAY")).toBe(true);

      // Disallowed transitions
      expect(isValidPresenceTransition("AWAY", "BUSY")).toBe(false);
      expect(isValidPresenceTransition("AVAILABLE", "AVAILABLE")).toBe(false);
      expect(isValidPresenceTransition("BUSY", "BUSY")).toBe(false);
      expect(isValidPresenceTransition("AWAY", "AWAY")).toBe(false);
    });

    it("splits intervals across clinic-timezone midnight accurately (Asia/Kolkata UTC+05:30)", () => {
      // 2026-11-27 23:50:00 IST = 2026-11-27T18:20:00.000Z
      // 2026-11-28 00:15:00 IST = 2026-11-27T18:45:00.000Z
      const segments = splitIntervalByClinicDate(
        "2026-11-27T18:20:00.000Z",
        "2026-11-27T18:45:00.000Z",
        "Asia/Kolkata"
      );

      expect(segments).toHaveLength(2);
      expect(segments[0]).toMatchObject({
        clinicDate: "2026-11-27",
        durationSeconds: 600,
      });
      expect(segments[1]).toMatchObject({
        clinicDate: "2026-11-28",
        durationSeconds: 900,
      });
    });

    it("computes live cumulative durations from closed totals plus active timestamp", () => {
      const result = computePresenceDurations({
        closedAvailableSeconds: 1200,
        closedBusySeconds: 300,
        closedAwaySeconds: 600,
        status: "AVAILABLE",
        hasActiveSession: true,
        effectiveStartedAt: "2026-11-27T05:00:00.000Z",
        nowMs: Date.parse("2026-11-27T05:05:30.000Z"),
      });

      expect(result.currentStatusSeconds).toBe(330);
      expect(result.availableSeconds).toBe(1530);
      expect(result.busySeconds).toBe(300);
      expect(result.awaySeconds).toBe(600);
    });
  });

  describe("2. Backend Lifecycle, Auto-Attendance & Concurrency", () => {
    it("defaults doctors and staff to AWAY with UNRECORDED attendance before any transition", async () => {
      const sim = makePresenceTestDb();
      const docDb = sim.createClientForCaller(doctorUserId);
      const staffDb = sim.createClientForCaller(staffUserId);

      const docSummary = await readMyPresenceSummary(
        docDb,
        doctorUserId,
        clinicId,
        new Date(sim.getNowMs())
      );
      const staffSummary = await readMyPresenceSummary(
        staffDb,
        staffUserId,
        clinicId,
        new Date(sim.getNowMs())
      );

      expect(docSummary.status).toBe("AWAY");
      expect(docSummary.hasActiveSession).toBe(true);
      expect(docSummary.attendanceStatus).toBe("UNRECORDED");
      expect(staffSummary.status).toBe("AWAY");
      expect(staffSummary.hasActiveSession).toBe(true);
      expect(staffSummary.attendanceStatus).toBe("UNRECORDED");
      expect(sim.attendanceRows).toHaveLength(0);
    });

    it("marks attendance PRESENT with first Available check_in_at and prevents duplicates across Away->Available", async () => {
      const sim = makePresenceTestDb();
      const docDb = sim.createClientForCaller(doctorUserId);

      const firstAvailTime = new Date(sim.getNowMs()).toISOString();
      const r1 = await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      expect(r1.status).toBe("AVAILABLE");
      expect(r1.attendanceStatus).toBe("PRESENT");
      expect(r1.checkInAt).toBe(firstAvailTime);
      expect(sim.attendanceRows).toHaveLength(1);

      // Available for 10 mins (600s) -> Busy for 5 mins (300s) -> Away for 3 mins (180s) -> Available again
      sim.advanceClockSeconds(600);
      await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "BUSY",
        expectedStatus: "AVAILABLE",
      });

      sim.advanceClockSeconds(300);
      await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AWAY",
        expectedStatus: "BUSY",
      });

      sim.advanceClockSeconds(180);
      const r4 = await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      // Same day's attendance record is continued (still 1 row, original check_in_at preserved)
      expect(sim.attendanceRows).toHaveLength(1);
      expect(r4.attendanceStatus).toBe("PRESENT");
      expect(r4.checkInAt).toBe(firstAvailTime);
      expect(r4.closedAvailableSeconds).toBe(600);
      expect(r4.closedBusySeconds).toBe(300);
      // 34,200s (from midnight 00:00 to 09:30 check-in) + 180s (break) = 34,380s
      expect(r4.closedAwaySeconds).toBe(34380);

      // Refresh after another 120 seconds: session and timers persist accurately
      sim.advanceClockSeconds(120);
      const refreshed = await readMyPresenceSummary(
        docDb,
        doctorUserId,
        clinicId,
        new Date(sim.getNowMs())
      );
      expect(refreshed.status).toBe("AVAILABLE");
      expect(refreshed.hasActiveSession).toBe(true);
      expect(refreshed.closedAvailableSeconds).toBe(600);
      const live = computePresenceDurations({
        closedAvailableSeconds: refreshed.closedAvailableSeconds,
        closedBusySeconds: refreshed.closedBusySeconds,
        closedAwaySeconds: refreshed.closedAwaySeconds,
        status: refreshed.status,
        hasActiveSession: refreshed.hasActiveSession,
        effectiveStartedAt: refreshed.effectiveStartedAt,
        nowMs: sim.getNowMs(),
      });
      expect(live.currentStatusSeconds).toBe(120);
      expect(live.availableSeconds).toBe(720);
      expect(live.busySeconds).toBe(300);
      expect(live.awaySeconds).toBe(34380);
    });

    it("rejects direct AWAY -> BUSY without checking in Available first", async () => {
      const sim = makePresenceTestDb();
      const staffDb = sim.createClientForCaller(staffUserId);

      await expect(
        transitionMyPresence(staffDb, staffUserId, {
          clinicId,
          status: "BUSY",
          expectedStatus: "AWAY",
        })
      ).rejects.toThrow(/Available first/i);

      expect(sim.attendanceRows).toHaveLength(0);
    });

    it("accepts only one valid transition under concurrent requests", async () => {
      const sim = makePresenceTestDb();
      const docDb = sim.createClientForCaller(doctorUserId);

      await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      const [resA, resB] = await Promise.allSettled([
        transitionMyPresence(docDb, doctorUserId, {
          clinicId,
          status: "BUSY",
          expectedStatus: "AVAILABLE",
        }),
        transitionMyPresence(docDb, doctorUserId, {
          clinicId,
          status: "AWAY",
          expectedStatus: "AVAILABLE",
        }),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
    });

    it("defaults to AWAY on a new clinic day even if member went AWAY on a previous day", async () => {
      const clock = new Date("2026-11-27T04:00:00.000Z");
      const todayStr = getClinicLocalDate(clock, "Asia/Kolkata");
      const yesterdayDate = new Date(clock.getTime() - 24 * 60 * 60 * 1000);
      const yesterdayStr = getClinicLocalDate(yesterdayDate, "Asia/Kolkata");

      const sim = makePresenceTestDb({
        nowMs: clock.getTime(),
        initialPresence: [
          {
            clinic_id: clinicId,
            user_id: staffUserId,
            role: "STAFF",
            status: "AWAY",
            status_started_at: yesterdayDate.toISOString(),
            clinic_date: yesterdayStr,
          },
        ],
      });
      const staffDb = sim.createClientForCaller(staffUserId);

      const summary = await readMyPresenceSummary(
        staffDb,
        staffUserId,
        clinicId,
        new Date(sim.getNowMs())
      );
      expect(summary.clinicDate).toBe(todayStr);
      expect(summary.status).toBe("AWAY");
      expect(summary.hasActiveSession).toBe(true);
      expect(summary.closedAwaySeconds).toBe(0);
      expect(summary.attendanceStatus).toBe("UNRECORDED");
    });

    it("passes exact named arguments (p_clinic_id, p_expected_status, p_new_status) to transition_member_presence RPC", async () => {
      const sim = makePresenceTestDb();
      const docDb = sim.createClientForCaller(doctorUserId);

      await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      expect(sim.rpcCalls[0]).toEqual({
        fn: "transition_member_presence",
        args: {
          p_clinic_id: clinicId,
          p_expected_status: "AWAY",
          p_new_status: "AVAILABLE",
        },
      });
      expect(Object.keys(sim.rpcCalls[0]!.args)).toEqual([
        "p_clinic_id",
        "p_expected_status",
        "p_new_status",
      ]);

      // When expectedStatus is omitted, p_expected_status is sent explicitly as null
      await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "BUSY",
      });

      expect(sim.rpcCalls[1]).toEqual({
        fn: "transition_member_presence",
        args: {
          p_clinic_id: clinicId,
          p_expected_status: null,
          p_new_status: "BUSY",
        },
      });
      expect(Object.keys(sim.rpcCalls[1]!.args)).toEqual([
        "p_clinic_id",
        "p_expected_status",
        "p_new_status",
      ]);
    });

    it("closes previous-day AWAY interval strictly at clinic-local midnight and attributes post-midnight time to new day Away interval", async () => {
      // Previous day 2026-11-27 23:50:00 IST (18:20:00Z) in AWAY state; transitions at 2026-11-28 00:10:00 IST
      const sim = makePresenceTestDb({
        timezone: "Asia/Kolkata",
        nowMs: Date.parse("2026-11-27T18:40:00.000Z"), // 2026-11-28 00:10:00 IST
        initialPresence: [
          {
            clinic_id: clinicId,
            user_id: doctorUserId,
            role: "DOCTOR",
            status: "AWAY",
            status_started_at: "2026-11-27T18:20:00.000Z", // 2026-11-27 23:50:00 IST
            clinic_date: "2026-11-27",
          },
        ],
      });
      const docDb = sim.createClientForCaller(doctorUserId);

      const res = await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      expect(res.clinicDate).toBe("2026-11-28");
      // Day 1 Away interval capped strictly at midnight: 23:50 -> 00:00 = 600 seconds
      // Day 2 Away interval from midnight 00:00 to 00:10 check-in = 600 seconds
      expect(res.closedAwaySeconds).toBe(600);
      expect(res.attendanceStatus).toBe("PRESENT");

      const day1Away = sim.intervalRows.filter(
        (i) => i.clinic_date === "2026-11-27" && i.status === "AWAY"
      );
      const day2Intervals = sim.intervalRows.filter((i) => i.clinic_date === "2026-11-28");
      expect(day1Away).toHaveLength(1);
      expect(day1Away[0]!.duration_seconds).toBe(600); // [23:50, 00:00) IST only
      expect(day1Away[0]!.ended_at).toBe("2026-11-27T18:30:00.000Z"); // 2026-11-28 00:00:00 IST
      expect(day2Intervals).toHaveLength(1);
      expect(day2Intervals[0]!.status).toBe("AWAY");
      expect(day2Intervals[0]!.duration_seconds).toBe(600); // [00:00, 00:10) IST
      expect(day2Intervals[0]!.started_at).toBe("2026-11-27T18:30:00.000Z");
      expect(day2Intervals[0]!.ended_at).toBe("2026-11-27T18:40:00.000Z");
    });

    it("rolls over previous-day AVAILABLE to AWAY on a new clinic day, closes at midnight, and requires explicit check-in", async () => {
      vi.useFakeTimers();
      try {
        // Set wall clock to 2026-11-28 09:00:00 IST (03:30:00Z)
        vi.setSystemTime(new Date("2026-11-28T03:30:00.000Z"));
        const sim = makePresenceTestDb({
          timezone: "Asia/Kolkata",
          nowMs: Date.parse("2026-11-28T03:30:00.000Z"),
          initialPresence: [
            {
              clinic_id: clinicId,
              user_id: doctorUserId,
              role: "DOCTOR",
              status: "AVAILABLE",
              status_started_at: "2026-11-27T17:30:00.000Z", // 2026-11-27 23:00:00 IST
              clinic_date: "2026-11-27",
            },
          ],
          initialIntervals: [
            {
              clinic_id: clinicId,
              user_id: doctorUserId,
              role: "DOCTOR",
              clinic_date: "2026-11-27",
              status: "BUSY",
              started_at: "2026-11-27T16:30:00.000Z",
              ended_at: "2026-11-27T17:30:00.000Z",
              duration_seconds: 3600,
            },
          ],
          initialAttendance: [
            {
              id: "att-yesterday-doc",
              clinic_id: clinicId,
              user_id: doctorUserId,
              role: "DOCTOR",
              date: "2026-11-27",
              status: "PRESENT",
              reason: null,
              recorded_by: doctorUserId,
              check_in_at: "2026-11-27T04:00:00.000Z",
            },
          ],
        });

        const docDb = sim.createClientForCaller(doctorUserId);
        const ownerDb = sim.createClientForCaller(ownerUserId);

        // 1. Before first transition on 2026-11-28: read-only summaries show AWAY & UNRECORDED
        const preSummary = await readMyPresenceSummary(
          docDb,
          doctorUserId,
          clinicId,
          new Date(sim.getNowMs())
        );
        expect(preSummary.clinicDate).toBe("2026-11-28");
        expect(preSummary.status).toBe("AWAY");
        expect(preSummary.hasActiveSession).toBe(true);
        expect(preSummary.effectiveStartedAt).toBe("2026-11-27T18:30:00.000Z");
        expect(preSummary.closedAvailableSeconds).toBe(0);
        expect(preSummary.attendanceStatus).toBe("UNRECORDED");

        const ownerTodayPre = await readTeamPresenceOverview(
          ownerDb,
          ownerUserId,
          clinicId,
          undefined,
          new Date(sim.getNowMs())
        );
        const docOwnerToday = ownerTodayPre.members.find((m) => m.userId === doctorUserId);
        expect(docOwnerToday?.status).toBe("AWAY");
        expect(docOwnerToday?.hasActiveSession).toBe(true);
        expect(docOwnerToday?.effectiveStartedAt).toBe("2026-11-27T18:30:00.000Z");
        expect(docOwnerToday?.attendanceStatus).toBe("UNRECORDED");

        // Owner inspecting yesterday (2026-11-27) before today's transition sees capped-at-midnight totals
        const ownerYesterdayPre = await readTeamPresenceOverview(
          ownerDb,
          ownerUserId,
          clinicId,
          "2026-11-27",
          new Date(sim.getNowMs())
        );
        const docOwnerYesterday = ownerYesterdayPre.members.find((m) => m.userId === doctorUserId);
        expect(docOwnerYesterday?.closedBusySeconds).toBe(3600);
        expect(docOwnerYesterday?.closedAvailableSeconds).toBe(3600); // [23:00, 24:00) IST only
        expect(docOwnerYesterday?.attendanceStatus).toBe("PRESENT");

        // 2. Stale AVAILABLE -> BUSY or direct AWAY -> BUSY on new day is rejected
        await expect(
          transitionMyPresence(docDb, doctorUserId, {
            clinicId,
            status: "BUSY",
            expectedStatus: "AVAILABLE",
          })
        ).rejects.toThrow(/concurrently/i);
        await expect(
          transitionMyPresence(docDb, doctorUserId, {
            clinicId,
            status: "BUSY",
            expectedStatus: "AWAY",
          })
        ).rejects.toThrow(/Available first/i);

        // Attendance for 2026-11-28 is still not auto-marked Present
        expect(
          sim.attendanceRows.find((a) => a.date === "2026-11-28" && a.user_id === doctorUserId)
        ).toBeUndefined();

        // 3. Explicit AWAY -> AVAILABLE checks in for 2026-11-28 and closes 2026-11-27 at midnight
        const res = await transitionMyPresence(docDb, doctorUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        });

        expect(res.clinicDate).toBe("2026-11-28");
        expect(res.status).toBe("AVAILABLE");
        expect(res.closedAvailableSeconds).toBe(0);
        expect(res.closedAwaySeconds).toBe(32400); // 9h from midnight (00:00 IST) to 09:00 IST
        expect(res.attendanceStatus).toBe("PRESENT");
        expect(res.checkInAt).toBe("2026-11-28T03:30:00.000Z");

        // Yesterday's intervals & attendance preserved, capped at midnight (2026-11-27T18:30:00Z = 00:00 IST)
        const yesterdayAvail = sim.intervalRows.find(
          (i) => i.clinic_date === "2026-11-27" && i.status === "AVAILABLE"
        );
        expect(yesterdayAvail?.duration_seconds).toBe(3600);
        expect(yesterdayAvail?.ended_at).toBe("2026-11-27T18:30:00.000Z");
        const todayIntervals = sim.intervalRows.filter((i) => i.clinic_date === "2026-11-28");
        expect(todayIntervals).toHaveLength(1);
        expect(todayIntervals[0]!).toMatchObject({
          clinic_date: "2026-11-28",
          status: "AWAY",
          started_at: "2026-11-27T18:30:00.000Z",
          ended_at: "2026-11-28T03:30:00.000Z",
          duration_seconds: 32400,
        });
        expect(
          sim.attendanceRows.find((a) => a.date === "2026-11-27" && a.user_id === doctorUserId)
            ?.check_in_at
        ).toBe("2026-11-27T04:00:00.000Z");
      } finally {
        vi.useRealTimers();
      }
    });

    it("rolls over previous-day BUSY to AWAY on a new clinic day, closes at midnight, and starts from AWAY", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-28T03:45:00.000Z")); // 09:15 IST
        const sim = makePresenceTestDb({
          timezone: "Asia/Kolkata",
          nowMs: Date.parse("2026-11-28T03:45:00.000Z"),
          initialPresence: [
            {
              clinic_id: clinicId,
              user_id: staffUserId,
              role: "STAFF",
              status: "BUSY",
              status_started_at: "2026-11-27T18:00:00.000Z", // 2026-11-27 23:30:00 IST
              clinic_date: "2026-11-27",
            },
          ],
          initialAttendance: [
            {
              id: "att-yesterday-staff",
              clinic_id: clinicId,
              user_id: staffUserId,
              role: "STAFF",
              date: "2026-11-27",
              status: "PRESENT",
              reason: null,
              recorded_by: staffUserId,
              check_in_at: "2026-11-27T03:30:00.000Z",
            },
          ],
        });
        const staffDb = sim.createClientForCaller(staffUserId);

        const preSummary = await readMyPresenceSummary(
          staffDb,
          staffUserId,
          clinicId,
          new Date(sim.getNowMs())
        );
        expect(preSummary.status).toBe("AWAY");
        expect(preSummary.hasActiveSession).toBe(true);
        expect(preSummary.effectiveStartedAt).toBe("2026-11-27T18:30:00.000Z");
        expect(preSummary.attendanceStatus).toBe("UNRECORDED");

        const res = await transitionMyPresence(staffDb, staffUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        });

        expect(res.clinicDate).toBe("2026-11-28");
        expect(res.status).toBe("AVAILABLE");
        expect(res.closedBusySeconds).toBe(0);
        expect(res.closedAwaySeconds).toBe(33300); // 9h 15m from midnight to 09:15 IST
        expect(res.attendanceStatus).toBe("PRESENT");

        const yesterdayBusy = sim.intervalRows.find(
          (i) => i.clinic_date === "2026-11-27" && i.status === "BUSY"
        );
        expect(yesterdayBusy?.duration_seconds).toBe(1800); // 23:30 -> 00:00 IST
        expect(yesterdayBusy?.ended_at).toBe("2026-11-27T18:30:00.000Z");
        const todayStaffIntervals = sim.intervalRows.filter((i) => i.clinic_date === "2026-11-28");
        expect(todayStaffIntervals).toHaveLength(1);
        expect(todayStaffIntervals[0]!.status).toBe("AWAY");
        expect(todayStaffIntervals[0]!.duration_seconds).toBe(33300);
      } finally {
        vi.useRealTimers();
      }
    });

    it("handles clinic-timezone DST fall-back and spring-forward midnight boundaries accurately", async () => {
      vi.useFakeTimers();
      try {
        // America/New_York DST fall-back day: 2026-11-01 (25-hour day: 04:00Z -> 05:00Z next midnight)
        // Member started AVAILABLE at 2026-11-01 00:30:00 EDT (2026-11-01T04:30:00.000Z)
        // Transitions on 2026-11-02 09:00:00 EST (2026-11-02T14:00:00.000Z)
        vi.setSystemTime(new Date("2026-11-02T14:00:00.000Z"));
        const fallBackSim = makePresenceTestDb({
          timezone: "America/New_York",
          nowMs: Date.parse("2026-11-02T14:00:00.000Z"),
          initialPresence: [
            {
              clinic_id: clinicId,
              user_id: doctorUserId,
              role: "DOCTOR",
              status: "AVAILABLE",
              status_started_at: "2026-11-01T04:30:00.000Z", // 00:30 EDT on 25h day
              clinic_date: "2026-11-01",
            },
          ],
        });
        const docDb1 = fallBackSim.createClientForCaller(doctorUserId);
        await transitionMyPresence(docDb1, doctorUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        });

        const nov1 = fallBackSim.intervalRows.find((i) => i.clinic_date === "2026-11-01");
        // 24.5 hours = 88,200 seconds across the 25-hour DST fall-back day
        expect(nov1?.duration_seconds).toBe(88200);
        expect(nov1?.ended_at).toBe("2026-11-02T05:00:00.000Z");
        const nov2Intervals = fallBackSim.intervalRows.filter((i) => i.clinic_date === "2026-11-02");
        expect(nov2Intervals).toHaveLength(1);
        expect(nov2Intervals[0]!.status).toBe("AWAY");
        expect(nov2Intervals[0]!.duration_seconds).toBe(32400); // 9h from midnight (05:00Z) to 09:00 EST (14:00Z)
        expect(nov2Intervals[0]!.started_at).toBe("2026-11-02T05:00:00.000Z");
        expect(nov2Intervals[0]!.ended_at).toBe("2026-11-02T14:00:00.000Z");

        // America/New_York DST spring-forward day: 2026-03-08 (23-hour day: 05:00Z -> 04:00Z next midnight)
        vi.setSystemTime(new Date("2026-03-09T13:00:00.000Z"));
        const springSim = makePresenceTestDb({
          timezone: "America/New_York",
          nowMs: Date.parse("2026-03-09T13:00:00.000Z"),
          initialPresence: [
            {
              clinic_id: clinicId,
              user_id: staffUserId,
              role: "STAFF",
              status: "BUSY",
              status_started_at: "2026-03-08T05:30:00.000Z", // 00:30 EST on 23h day
              clinic_date: "2026-03-08",
            },
          ],
        });
        const staffDb2 = springSim.createClientForCaller(staffUserId);
        await transitionMyPresence(staffDb2, staffUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        });

        const mar8 = springSim.intervalRows.find((i) => i.clinic_date === "2026-03-08");
        // 22.5 hours = 81,000 seconds across the 23-hour DST spring-forward day
        expect(mar8?.duration_seconds).toBe(81000);
        expect(mar8?.ended_at).toBe("2026-03-09T04:00:00.000Z");
        const mar9Intervals = springSim.intervalRows.filter((i) => i.clinic_date === "2026-03-09");
        expect(mar9Intervals).toHaveLength(1);
        expect(mar9Intervals[0]!.status).toBe("AWAY");
        expect(mar9Intervals[0]!.duration_seconds).toBe(32400); // 9h from midnight (04:00Z) to 09:00 EDT (13:00Z)
        expect(mar9Intervals[0]!.started_at).toBe("2026-03-09T04:00:00.000Z");
        expect(mar9Intervals[0]!.ended_at).toBe("2026-03-09T13:00:00.000Z");
      } finally {
        vi.useRealTimers();
      }
    });

    it("automatically marks attendance PRESENT on Away -> Available even when owner previously recorded ABSENT while preserving audit history", async () => {
      const clinicDate = "2026-11-27";
      const sim = makePresenceTestDb({
        nowMs: Date.parse("2026-11-27T04:15:00.000Z"), // 09:45 IST
        initialAttendance: [
          {
            id: "att-owner-absent-1",
            clinic_id: clinicId,
            user_id: staffUserId,
            role: "STAFF",
            date: clinicDate,
            status: "ABSENT",
            reason: "Late arrival",
            recorded_by: ownerUserId,
            check_in_at: null,
          },
        ],
      });
      const staffDb = sim.createClientForCaller(staffUserId);

      const res = await transitionMyPresence(staffDb, staffUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      expect(sim.attendanceRows).toHaveLength(1);
      expect(sim.attendanceRows[0]!.id).toBe("att-owner-absent-1");
      expect(sim.attendanceRows[0]!.status).toBe("PRESENT");
      expect(sim.attendanceRows[0]!.check_in_at).toBe("2026-11-27T04:15:00.000Z");
      expect(res.attendanceStatus).toBe("PRESENT");
      expect(res.checkInAt).toBe("2026-11-27T04:15:00.000Z");

      // Audit log preserves historical owner-recorded ABSENT context
      expect(sim.auditLogs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "ATTENDANCE_CORRECTED",
            entity_type: "clinic_attendance",
            entity_id: "att-owner-absent-1",
            metadata: expect.objectContaining({
              previous_status: "ABSENT",
              previous_reason: "Late arrival",
              previous_recorded_by: ownerUserId,
              status: "PRESENT",
              source: "PRESENCE_CHECK_IN",
              is_correction: true,
            }),
          }),
        ])
      );
    });

    it("blocks presence transitions when doctor has an approved leave for today", async () => {
      const sim = makePresenceTestDb({
        nowMs: Date.parse("2026-11-27T04:00:00.000Z"),
        doctorLeaves: [{ id: "leave-1", date: "2026-11-27", status: "APPROVED" }],
      });
      const docDb = sim.createClientForCaller(doctorUserId);

      await expect(
        transitionMyPresence(docDb, doctorUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        })
      ).rejects.toThrow(/Approved leave is active/i);

      expect(sim.attendanceRows).toHaveLength(0);
    });
  });

  describe("3. Security, Authorization & Cross-Clinic Isolation", () => {
    it("allows Clinic Owner to view team presence and prevents doctors/staff/strangers or cross-clinic access", async () => {
      const sim = makePresenceTestDb();
      const docDb = sim.createClientForCaller(doctorUserId);
      const staffDb = sim.createClientForCaller(staffUserId);
      const ownerDb = sim.createClientForCaller(ownerUserId);
      const strangerDb = sim.createClientForCaller(strangerUserId);

      await transitionMyPresence(docDb, doctorUserId, {
        clinicId,
        status: "AVAILABLE",
        expectedStatus: "AWAY",
      });

      const overview = await readTeamPresenceOverview(
        ownerDb,
        ownerUserId,
        clinicId,
        undefined,
        new Date(sim.getNowMs())
      );
      expect(overview.members).toHaveLength(2);
      const docItem = overview.members.find((m) => m.userId === doctorUserId);
      const staffItem = overview.members.find((m) => m.userId === staffUserId);
      expect(docItem?.status).toBe("AVAILABLE");
      expect(docItem?.attendanceStatus).toBe("PRESENT");
      expect(staffItem?.status).toBe("AWAY");
      expect(staffItem?.attendanceStatus).toBe("UNRECORDED");

      // Non-owners cannot call readTeamPresenceOverview
      await expect(
        readTeamPresenceOverview(docDb, doctorUserId, clinicId, undefined, new Date(sim.getNowMs()))
      ).rejects.toThrow();
      await expect(
        readTeamPresenceOverview(
          staffDb,
          staffUserId,
          clinicId,
          undefined,
          new Date(sim.getNowMs())
        )
      ).rejects.toThrow();
      await expect(
        readTeamPresenceOverview(
          strangerDb,
          strangerUserId,
          clinicId,
          undefined,
          new Date(sim.getNowMs())
        )
      ).rejects.toThrow();

      // Cross-clinic isolation
      await expect(
        readTeamPresenceOverview(
          ownerDb,
          ownerUserId,
          otherClinicId,
          undefined,
          new Date(sim.getNowMs())
        )
      ).rejects.toThrow();
      await expect(
        readMyPresenceSummary(docDb, doctorUserId, otherClinicId, new Date(sim.getNowMs()))
      ).rejects.toThrow();
      await expect(
        readMyPresenceSummary(ownerDb, ownerUserId, clinicId, new Date(sim.getNowMs()))
      ).rejects.toThrow();
    });
  });

  describe("4. UI Components: Profile Dropdown, Dashboards & Contrast", () => {
    it("renders Staff presence control inside UserMenu profile dropdown defaulting to Away", async () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
      });
      qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });
      qc.setQueryData(["my-presence", staffUserId, clinicId], {
        clinicId,
        userId: staffUserId,
        role: "STAFF",
        clinicDate: "2026-11-27",
        timezone: "Asia/Kolkata",
        status: "AWAY",
        hasActiveSession: false,
        isOnApprovedLeave: false,
        statusStartedAt: null,
        effectiveStartedAt: null,
        serverNow: "2026-11-27T04:00:00.000Z",
        closedAvailableSeconds: 0,
        closedBusySeconds: 0,
        closedAwaySeconds: 0,
        attendanceStatus: "UNRECORDED",
        checkInAt: null,
      });

      mockTransitionPresenceServerFn.mockResolvedValue({
        clinicId,
        userId: staffUserId,
        role: "STAFF",
        clinicDate: "2026-11-27",
        timezone: "Asia/Kolkata",
        status: "AVAILABLE",
        hasActiveSession: true,
        isOnApprovedLeave: false,
        statusStartedAt: "2026-11-27T04:00:00.000Z",
        effectiveStartedAt: "2026-11-27T04:00:00.000Z",
        serverNow: "2026-11-27T04:00:00.000Z",
        closedAvailableSeconds: 0,
        closedBusySeconds: 0,
        closedAwaySeconds: 0,
        attendanceStatus: "PRESENT",
        checkInAt: "2026-11-27T04:00:00.000Z",
      });

      render(
        <QueryClientProvider client={qc}>
          <UserMenu
            name="Ramesh Kumar"
            email="ramesh@clinic.org"
            onSignOut={vi.fn()}
            role="STAFF"
            clinicId={clinicId}
            userId={staffUserId}
            defaultOpen={true}
          />
        </QueryClientProvider>
      );

      expect(screen.getByTestId("staff-presence-indicator").className).toContain("bg-amber-500");
      expect(screen.getByRole("radio", { name: /away/i })).toBeDisabled();
      expect(screen.getByRole("radio", { name: /busy/i })).toBeDisabled();

      const availableOption = screen.getByRole("radio", { name: /available/i });
      expect(availableOption).not.toBeDisabled();
      fireEvent.click(availableOption);

      await waitFor(() => {
        expect(mockTransitionPresenceServerFn).toHaveBeenCalledWith({
          data: {
            clinicId,
            status: "AVAILABLE",
            expectedStatus: "AWAY",
          },
        });
      });

      // After switching Away -> Available, Busy becomes enabled and Available is selected
      await waitFor(() => {
        expect(screen.getByRole("radio", { name: /available/i })).toBeDisabled();
        expect(screen.getByRole("radio", { name: /busy/i })).not.toBeDisabled();
        expect(screen.getByRole("radio", { name: /away/i })).not.toBeDisabled();
      });
    });

    it("Doctor Dashboard shows compact live time widget with NO status-changing controls", () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
      });
      const nowIso = new Date().toISOString();
      const startedIso = new Date(Date.now() - 125_000).toISOString(); // 00:02:05 ago

      qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });
      qc.setQueryData(["my-doctor-profile", clinicId], {
        id: doctorProfileId,
        specialization: "Cardiology",
        availability: { leaves: [] },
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
        statusStartedAt: startedIso,
        effectiveStartedAt: startedIso,
        serverNow: nowIso,
        closedAvailableSeconds: 600,
        closedBusySeconds: 300,
        closedAwaySeconds: 60,
        attendanceStatus: "PRESENT",
        checkInAt: startedIso,
      });

      render(
        <QueryClientProvider client={qc}>
          <DoctorDashboardView userId={doctorUserId} clinicId={clinicId} />
        </QueryClientProvider>
      );

      const widget = screen.getByTestId("live-presence-widget");
      expect(widget).toBeInTheDocument();
      expect(within(widget).getByText("Present")).toBeInTheDocument();
      expect(within(widget).getByTestId("live-presence-status-label")).toHaveTextContent("Available");
      expect(within(widget).getByTestId("live-presence-current-timer")).toHaveTextContent("00:02:05");
      expect(within(widget).getByTestId("live-presence-available-total")).toHaveTextContent("00:12:05");
      expect(within(widget).getByTestId("live-presence-busy-total")).toHaveTextContent("00:05:00");
      expect(within(widget).getByTestId("live-presence-away-total")).toHaveTextContent("00:01:00");

      // Critical UI constraint: NO status-changing radio/selector controls on Doctor Dashboard
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(screen.queryByRole("radio")).toBeNull();
    });

    it("Staff Dashboard shows compact live time widget with NO status-changing controls", () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
      });
      const nowIso = new Date().toISOString();
      const startedIso = new Date(Date.now() - 65_000).toISOString(); // 00:01:05 ago

      qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });
      qc.setQueryData(["my-presence", staffUserId, clinicId], {
        clinicId,
        userId: staffUserId,
        role: "STAFF",
        clinicDate: "2026-11-27",
        timezone: "Asia/Kolkata",
        status: "BUSY",
        hasActiveSession: true,
        isOnApprovedLeave: false,
        statusStartedAt: startedIso,
        effectiveStartedAt: startedIso,
        serverNow: nowIso,
        closedAvailableSeconds: 1800,
        closedBusySeconds: 0,
        closedAwaySeconds: 120,
        attendanceStatus: "PRESENT",
        checkInAt: startedIso,
      });

      render(
        <QueryClientProvider client={qc}>
          <ReceptionistDashboardView userId={staffUserId} clinicId={clinicId} />
        </QueryClientProvider>
      );

      const widget = screen.getByTestId("live-presence-widget");
      expect(widget).toBeInTheDocument();
      expect(within(widget).getByText("Present")).toBeInTheDocument();
      expect(within(widget).getByTestId("live-presence-status-label")).toHaveTextContent("Busy");
      expect(within(widget).getByTestId("live-presence-current-timer")).toHaveTextContent("00:01:05");
      expect(within(widget).getByTestId("live-presence-available-total")).toHaveTextContent("00:30:00");
      expect(within(widget).getByTestId("live-presence-busy-total")).toHaveTextContent("00:01:05");
      expect(within(widget).getByTestId("live-presence-away-total")).toHaveTextContent("00:02:00");

      // Critical UI constraint: NO status-changing radio/selector controls on Staff Dashboard
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(screen.queryByRole("radio")).toBeNull();
    });

    it("Clinic Owner Dashboard displays Team Presence & Attendance with Doctor/Staff filters", async () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
      });
      const nowIso = new Date().toISOString();
      const startedIso = new Date(Date.now() - 300_000).toISOString();

      qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });
      qc.setQueryData(["team-presence", ownerUserId, clinicId, "today"], {
        clinicId,
        clinicDate: "2026-11-27",
        timezone: "Asia/Kolkata",
        serverNow: nowIso,
        members: [
          {
            id: doctorProfileId,
            userId: doctorUserId,
            role: "DOCTOR",
            displayName: "Aarthi Reddy",
            specialization: "Cardiology",
            status: "AVAILABLE",
            hasActiveSession: true,
            isOnApprovedLeave: false,
            statusStartedAt: startedIso,
            effectiveStartedAt: startedIso,
            closedAvailableSeconds: 600,
            closedBusySeconds: 0,
            closedAwaySeconds: 0,
            attendanceStatus: "PRESENT",
            checkInAt: startedIso,
          },
          {
            id: staffMemberId,
            userId: staffUserId,
            role: "STAFF",
            displayName: "Ramesh Kumar",
            specialization: null,
            status: "AWAY",
            hasActiveSession: false,
            isOnApprovedLeave: false,
            statusStartedAt: null,
            effectiveStartedAt: null,
            closedAvailableSeconds: 0,
            closedBusySeconds: 0,
            closedAwaySeconds: 0,
            attendanceStatus: "UNRECORDED",
            checkInAt: null,
          },
        ],
      });

      render(
        <QueryClientProvider client={qc}>
          <ClinicOwnerDashboardView userId={ownerUserId} clinicId={clinicId} />
        </QueryClientProvider>
      );

      const section = screen.getByTestId("team-presence-section");
      expect(section).toBeInTheDocument();
      expect(within(section).getByText("Dr. Aarthi Reddy")).toBeInTheDocument();
      expect(within(section).getByText("Ramesh Kumar")).toBeInTheDocument();

      // Filter to Doctors only
      fireEvent.mouseDown(within(section).getByRole("tab", { name: /doctors/i }), {
        button: 0,
        ctrlKey: false,
      });
      expect(within(section).getByText("Dr. Aarthi Reddy")).toBeInTheDocument();
      expect(within(section).queryByText("Ramesh Kumar")).not.toBeInTheDocument();

      // Filter to Staff only
      fireEvent.mouseDown(within(section).getByRole("tab", { name: /staff/i }), {
        button: 0,
        ctrlKey: false,
      });
      expect(within(section).queryByText("Dr. Aarthi Reddy")).not.toBeInTheDocument();
      expect(within(section).getByText("Ramesh Kumar")).toBeInTheDocument();
    });

    it("renders StatusBadge Present and Absent labels with readable contrast classes", () => {
      render(
        <div>
          <StatusBadge tone="success">Present</StatusBadge>
          <StatusBadge tone="danger">Absent</StatusBadge>
        </div>
      );
      const present = screen.getByText("Present");
      const absent = screen.getByText("Absent");
      expect(present.className).toContain("text-success-foreground");
      expect(absent.className).toContain("text-red-700");
      expect(absent.className).toContain("dark:text-red-300");
    });

    it("dashboard widget displays AWAY, live timer from midnight, and Not marked on a new clinic day before first transition", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-28T03:30:00.000Z")); // 2026-11-28 09:00 IST
        const sim = makePresenceTestDb({
          timezone: "Asia/Kolkata",
          nowMs: Date.parse("2026-11-28T03:30:00.000Z"),
          initialPresence: [
            {
              clinic_id: clinicId,
              user_id: doctorUserId,
              role: "DOCTOR",
              status: "AVAILABLE",
              status_started_at: "2026-11-27T17:30:00.000Z",
              clinic_date: "2026-11-27",
            },
          ],
        });
        const docDb = sim.createClientForCaller(doctorUserId);
        const rolloverSummary = await readMyPresenceSummary(
          docDb,
          doctorUserId,
          clinicId,
          new Date(sim.getNowMs())
        );

        const qc = new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
        });
        qc.setQueryData(["clinic-hours", clinicId], { timezone: "Asia/Kolkata" });
        qc.setQueryData(["my-doctor-profile", clinicId], {
          id: doctorProfileId,
          specialization: "Cardiology",
          availability: { daily_overrides: { "2026-11-27": "AVAILABLE" }, leaves: [] },
        });
        qc.setQueryData(["my-presence", doctorUserId, clinicId], rolloverSummary);

        render(
          <QueryClientProvider client={qc}>
            <DoctorDashboardView userId={doctorUserId} clinicId={clinicId} />
          </QueryClientProvider>
        );

        const widget = screen.getByTestId("live-presence-widget");
        expect(within(widget).getByText("Not marked")).toBeInTheDocument();
        expect(within(widget).getByTestId("live-presence-status-label")).toHaveTextContent("Away");
        // 9 hours elapsed since midnight (00:00 IST -> 09:00 IST = 09:00:00)
        expect(within(widget).getByTestId("live-presence-current-timer")).toHaveTextContent("09:00:00");
        expect(within(widget).getByTestId("live-presence-available-total")).toHaveTextContent("00:00:00");
        expect(within(widget).getByTestId("live-presence-busy-total")).toHaveTextContent("00:00:00");
        expect(within(widget).getByTestId("live-presence-away-total")).toHaveTextContent("09:00:00");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("5. New-Day Away Duration Accounting & Day Boundary Enforcement", () => {
    it("member checking in at 10:30 AM receives 10:30:00 Away duration under agreed clinic-local midnight boundary", async () => {
      vi.useFakeTimers();
      try {
        // Wall clock at 2026-11-28 10:30:00 IST (05:00:00Z)
        vi.setSystemTime(new Date("2026-11-28T05:00:00.000Z"));
        const sim = makePresenceTestDb({
          timezone: "Asia/Kolkata",
          nowMs: Date.parse("2026-11-28T05:00:00.000Z"),
          initialPresence: [
            {
              clinic_id: clinicId,
              user_id: doctorUserId,
              role: "DOCTOR",
              status: "AVAILABLE",
              status_started_at: "2026-11-27T17:30:00.000Z", // Yesterday 23:00 IST
              clinic_date: "2026-11-27",
            },
          ],
        });
        const docDb = sim.createClientForCaller(doctorUserId);

        // Prior to check-in: effective status is AWAY starting at clinic-local midnight (2026-11-27T18:30:00Z)
        const summary = await readMyPresenceSummary(
          docDb,
          doctorUserId,
          clinicId,
          new Date(sim.getNowMs())
        );
        expect(summary.status).toBe("AWAY");
        expect(summary.hasActiveSession).toBe(true);
        expect(summary.effectiveStartedAt).toBe("2026-11-27T18:30:00.000Z");
        expect(summary.attendanceStatus).toBe("UNRECORDED");

        // Live dashboard calculation before check-in shows 10:30:00 elapsed Away time
        const preCheckInDurations = computePresenceDurations({
          closedAvailableSeconds: summary.closedAvailableSeconds,
          closedBusySeconds: summary.closedBusySeconds,
          closedAwaySeconds: summary.closedAwaySeconds,
          status: summary.status,
          hasActiveSession: summary.hasActiveSession,
          effectiveStartedAt: summary.effectiveStartedAt,
          nowMs: Date.parse("2026-11-28T05:00:00.000Z"),
        });
        expect(preCheckInDurations.currentStatusSeconds).toBe(37800);
        expect(formatDurationHMS(preCheckInDurations.currentStatusSeconds)).toBe("10:30:00");
        expect(formatDurationHMS(preCheckInDurations.awaySeconds)).toBe("10:30:00");

        // Member transitions AWAY -> AVAILABLE at 10:30 AM
        const res = await transitionMyPresence(docDb, doctorUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        });

        // 10 hours 30 minutes = 37,800 seconds
        expect(res.status).toBe("AVAILABLE");
        expect(res.closedAwaySeconds).toBe(37800);
        expect(formatDurationHMS(res.closedAwaySeconds)).toBe("10:30:00");
        expect(res.attendanceStatus).toBe("PRESENT");
        expect(res.checkInAt).toBe("2026-11-28T05:00:00.000Z");

        // Persisted Away interval for 2026-11-28 strictly spans [00:00 IST, 10:30 IST)
        const day2AwayInterval = sim.intervalRows.find(
          (i) => i.clinic_date === "2026-11-28" && i.status === "AWAY"
        );
        expect(day2AwayInterval).toMatchObject({
          clinic_id: clinicId,
          user_id: doctorUserId,
          clinic_date: "2026-11-28",
          status: "AWAY",
          started_at: "2026-11-27T18:30:00.000Z", // 00:00:00 IST
          ended_at: "2026-11-28T05:00:00.000Z",   // 10:30:00 IST
          duration_seconds: 37800,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("calculates 01:30:00 Away duration when clinic operating hours define day start at 09:00 AM for check-in at 10:30 AM", () => {
      // Operating hours opening: 09:00 AM IST (03:30:00Z)
      // Check-in timestamp: 10:30 AM IST (05:00:00Z)
      const openingIso = clinicLocalToUtc("2026-11-28", "09:00", "Asia/Kolkata").toISOString();
      const checkInIso = clinicLocalToUtc("2026-11-28", "10:30", "Asia/Kolkata").toISOString();

      const segs = splitIntervalByClinicDate(openingIso, checkInIso, "Asia/Kolkata");
      expect(segs).toHaveLength(1);
      expect(segs[0]!.durationSeconds).toBe(5400); // 1 hour 30 minutes = 5,400s
      expect(formatDurationHMS(segs[0]!.durationSeconds)).toBe("01:30:00");

      const durations = computePresenceDurations({
        closedAvailableSeconds: 0,
        closedBusySeconds: 0,
        closedAwaySeconds: segs[0]!.durationSeconds,
        status: "AVAILABLE",
        hasActiveSession: true,
        effectiveStartedAt: checkInIso,
        nowMs: Date.parse(checkInIso),
      });
      expect(durations.awaySeconds).toBe(5400);
      expect(formatDurationHMS(durations.awaySeconds)).toBe("01:30:00");
    });

    it("new member with no previous presence record starts from AWAY at midnight and persists Away interval on first check-in", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-28T05:00:00.000Z")); // 10:30 IST
        const sim = makePresenceTestDb({
          timezone: "Asia/Kolkata",
          nowMs: Date.parse("2026-11-28T05:00:00.000Z"),
          initialPresence: [], // Brand new user, zero presence records
        });
        const staffDb = sim.createClientForCaller(staffUserId);

        // Before check-in: summary shows effective status AWAY from midnight
        const preSummary = await readMyPresenceSummary(
          staffDb,
          staffUserId,
          clinicId,
          new Date(sim.getNowMs())
        );
        expect(preSummary.status).toBe("AWAY");
        expect(preSummary.hasActiveSession).toBe(true);
        expect(preSummary.effectiveStartedAt).toBe("2026-11-27T18:30:00.000Z");
        expect(preSummary.attendanceStatus).toBe("UNRECORDED");
        expect(sim.attendanceRows).toHaveLength(0);

        // Check in: transition AWAY -> AVAILABLE
        const res = await transitionMyPresence(staffDb, staffUserId, {
          clinicId,
          status: "AVAILABLE",
          expectedStatus: "AWAY",
        });

        expect(res.status).toBe("AVAILABLE");
        expect(res.closedAwaySeconds).toBe(37800);
        expect(formatDurationHMS(res.closedAwaySeconds)).toBe("10:30:00");
        expect(res.attendanceStatus).toBe("PRESENT");
        expect(res.checkInAt).toBe("2026-11-28T05:00:00.000Z");

        // Exactly one AWAY interval created for the user from midnight to 10:30 AM
        const intervals = sim.intervalRows.filter((i) => i.user_id === staffUserId);
        expect(intervals).toHaveLength(1);
        expect(intervals[0]).toMatchObject({
          clinic_id: clinicId,
          user_id: staffUserId,
          clinic_date: "2026-11-28",
          status: "AWAY",
          started_at: "2026-11-27T18:30:00.000Z",
          ended_at: "2026-11-28T05:00:00.000Z",
          duration_seconds: 37800,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("concurrent transition requests do not create duplicate or overlapping Away intervals", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-28T05:00:00.000Z")); // 10:30 IST
        const sim = makePresenceTestDb({
          timezone: "Asia/Kolkata",
          nowMs: Date.parse("2026-11-28T05:00:00.000Z"),
          initialPresence: [],
        });
        const docDb = sim.createClientForCaller(doctorUserId);

        const [r1, r2] = await Promise.allSettled([
          transitionMyPresence(docDb, doctorUserId, {
            clinicId,
            status: "AVAILABLE",
            expectedStatus: "AWAY",
          }),
          transitionMyPresence(docDb, doctorUserId, {
            clinicId,
            status: "AVAILABLE",
            expectedStatus: "AWAY",
          }),
        ]);

        const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
        const rejected = [r1, r2].filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        // Strictly one Away interval recorded
        const awayIntervals = sim.intervalRows.filter(
          (i) => i.user_id === doctorUserId && i.clinic_date === "2026-11-28" && i.status === "AWAY"
        );
        expect(awayIntervals).toHaveLength(1);
        expect(awayIntervals[0]!.duration_seconds).toBe(37800);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
