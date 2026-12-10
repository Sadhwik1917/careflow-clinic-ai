import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";

export type AttendanceRow = Database["public"]["Tables"]["clinic_attendance"]["Row"];
export type AttendanceStatus = "PRESENT" | "ABSENT";
export type AttendanceDisplayStatus = AttendanceStatus | "UNRECORDED";

export const PRESENCE_STATUSES = ["AVAILABLE", "BUSY", "AWAY"] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];

export const ALLOWED_PRESENCE_TRANSITIONS: Record<PresenceStatus, readonly PresenceStatus[]> = {
  AWAY: ["AVAILABLE"],
  AVAILABLE: ["BUSY", "AWAY"],
  BUSY: ["AVAILABLE", "AWAY"],
};

export function isValidPresenceTransition(from: PresenceStatus, to: PresenceStatus): boolean {
  if (from === to) return false;
  return ALLOWED_PRESENCE_TRANSITIONS[from].includes(to);
}

/** Formats non-negative whole seconds as HH:MM:SS. */
export function formatDurationHMS(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  return [
    String(hours).padStart(2, "0"),
    String(minutes).padStart(2, "0"),
    String(seconds).padStart(2, "0"),
  ].join(":");
}

export interface ComputedPresenceDurations {
  currentStatusSeconds: number;
  availableSeconds: number;
  busySeconds: number;
  awaySeconds: number;
}

/**
 * Computes live cumulative durations (in whole seconds) for Available, Busy, and Away
 * from persisted closed-interval totals + the currently open interval start timestamp.
 */
export function computePresenceDurations(params: {
  closedAvailableSeconds: number;
  closedBusySeconds: number;
  closedAwaySeconds: number;
  status: PresenceStatus;
  hasActiveSession: boolean;
  effectiveStartedAt: string | null;
  nowMs: number;
}): ComputedPresenceDurations {
  let currentStatusSeconds = 0;
  if (params.hasActiveSession && params.effectiveStartedAt) {
    const startMs = Date.parse(params.effectiveStartedAt);
    if (!Number.isNaN(startMs)) {
      currentStatusSeconds = Math.max(0, Math.floor((params.nowMs - startMs) / 1000));
    }
  }

  return {
    currentStatusSeconds,
    availableSeconds:
      params.closedAvailableSeconds + (params.status === "AVAILABLE" ? currentStatusSeconds : 0),
    busySeconds:
      params.closedBusySeconds + (params.status === "BUSY" ? currentStatusSeconds : 0),
    awaySeconds:
      params.closedAwaySeconds + (params.status === "AWAY" ? currentStatusSeconds : 0),
  };
}

export interface MemberPresenceSummary {
  clinicId: string;
  userId: string;
  role: "DOCTOR" | "STAFF";
  clinicDate: string;
  timezone: string;
  status: PresenceStatus;
  hasActiveSession: boolean;
  isOnApprovedLeave: boolean;
  statusStartedAt: string | null;
  effectiveStartedAt: string | null;
  serverNow: string;
  closedAvailableSeconds: number;
  closedBusySeconds: number;
  closedAwaySeconds: number;
  attendanceStatus: AttendanceDisplayStatus;
  checkInAt: string | null;
}

export interface TeamPresenceMemberItem {
  id: string;
  userId: string;
  role: "DOCTOR" | "STAFF";
  displayName: string;
  specialization?: string | null;
  status: PresenceStatus;
  hasActiveSession: boolean;
  isOnApprovedLeave: boolean;
  statusStartedAt: string | null;
  effectiveStartedAt: string | null;
  closedAvailableSeconds: number;
  closedBusySeconds: number;
  closedAwaySeconds: number;
  attendanceStatus: AttendanceDisplayStatus;
  checkInAt: string | null;
}

export interface TeamPresenceOverview {
  clinicId: string;
  clinicDate: string;
  timezone: string;
  serverNow: string;
  members: TeamPresenceMemberItem[];
}

export interface AttendanceRecord extends AttendanceRow {
  display_name?: string | null;
}

export interface AttendanceMemberItem {
  id: string; // doctor_profile_id or clinic_member_id
  user_id: string;
  role: "DOCTOR" | "STAFF";
  display_name: string;
  specialization?: string | null;
  date: string;
  status: AttendanceDisplayStatus;
  reason: string | null;
  attendance_id: string | null;
  recorded_by: string | null;
  updated_at: string | null;
}

export interface AttendanceCounts {
  total: number;
  present: number;
  absent: number;
  unrecorded: number;
}

export interface AttendanceSummary {
  date: string;
  timezone: string;
  doctors: AttendanceCounts;
  staff: AttendanceCounts;
  doctorRows: AttendanceMemberItem[];
  staffRows: AttendanceMemberItem[];
}

export interface AttendanceDayTrend {
  date: string;
  doctorsPresent: number;
  doctorsAbsent: number;
  staffPresent: number;
  staffAbsent: number;
}

export interface AttendanceAnalyticsResult {
  range: "today" | "7d" | "30d" | "custom";
  startDate: string;
  endDate: string;
  totalDays: number;
  doctors: {
    totalMembers: number;
    totalPresentCount: number;
    totalAbsentCount: number;
  };
  staff: {
    totalMembers: number;
    totalPresentCount: number;
    totalAbsentCount: number;
  };
  dailyTrends: AttendanceDayTrend[];
  latestSummary: AttendanceSummary;
}

export const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const markDoctorAbsentSchema = z.object({
  clinicId: z.string().uuid(),
  doctorProfileId: z.string().uuid(),
  date: z.string().regex(dateRegex, "Date must be formatted as YYYY-MM-DD"),
  reason: z.string().trim().max(500, "Reason cannot exceed 500 characters").optional().default("Unplanned absence / emergency leave"),
});

export type MarkDoctorAbsentInput = z.infer<typeof markDoctorAbsentSchema>;

export const recordAttendanceSchema = z.object({
  clinicId: z.string().uuid(),
  userId: z.string().uuid(),
  role: z.enum(["DOCTOR", "STAFF"]),
  date: z.string().regex(dateRegex, "Date must be formatted as YYYY-MM-DD"),
  status: z.enum(["PRESENT", "ABSENT"]),
  reason: z.string().trim().max(500, "Reason cannot exceed 500 characters").nullish(),
});

export type RecordAttendanceInput = z.infer<typeof recordAttendanceSchema>;

export const attendanceQuerySchema = z.object({
  clinicId: z.string().uuid(),
  date: z.string().regex(dateRegex).optional(),
});

export const ATTENDANCE_RANGES = ["today", "7d", "30d", "custom"] as const;
export type AttendanceRange = (typeof ATTENDANCE_RANGES)[number];

export const attendanceAnalyticsSchema = z.object({
  clinicId: z.string().uuid(),
  range: z.enum(ATTENDANCE_RANGES).default("today"),
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
});

export const presenceQuerySchema = z.object({
  clinicId: z.string().uuid(),
});

export const transitionPresenceSchema = z.object({
  clinicId: z.string().uuid(),
  status: z.enum(PRESENCE_STATUSES),
  expectedStatus: z.enum(PRESENCE_STATUSES).optional(),
});

export type TransitionPresenceInput = z.infer<typeof transitionPresenceSchema>;

export const teamPresenceQuerySchema = z.object({
  clinicId: z.string().uuid(),
  date: z.string().regex(dateRegex).optional(),
});

