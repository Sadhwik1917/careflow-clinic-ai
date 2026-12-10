import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  markDoctorAbsentSchema,
  recordAttendanceSchema,
  attendanceQuerySchema,
  attendanceAnalyticsSchema,
  presenceQuerySchema,
  transitionPresenceSchema,
  teamPresenceQuerySchema,
} from "./attendance";

/**
 * Owner marks doctor absent for a specific date (unplanned absence or emergency leave).
 */
export const markDoctorAbsentFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => markDoctorAbsentSchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.markDoctorAbsent(context.supabase, context.userId, data);
  });

/**
 * Owner records or corrects attendance (Present or Absent) for doctor or staff.
 */
export const recordAttendanceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => recordAttendanceSchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.recordAttendance(context.supabase, context.userId, data);
  });

/**
 * Reads attendance breakdown and honest counts for a specific date.
 */
export const getAttendanceForDateFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => attendanceQuerySchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.readAttendanceForDate(context.supabase, context.userId, data.clinicId, data.date);
  });

/**
 * Reads attendance analytics across a date or date range.
 */
export const getAttendanceAnalyticsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => attendanceAnalyticsSchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.readAttendanceAnalytics(
      context.supabase,
      context.userId,
      data.clinicId,
      data.range,
      data.startDate,
      data.endDate
    );
  });

/**
 * Reads the authenticated doctor or staff member's live presence state,
 * cumulative daily durations, and today's attendance status.
 */
export const getMyPresenceSummaryFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => presenceQuerySchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.readMyPresenceSummary(context.supabase, context.userId, data.clinicId);
  });

/**
 * Transitions the authenticated doctor or staff member's presence status
 * atomically on the backend using server-generated timestamps.
 */
export const transitionMyPresenceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => transitionPresenceSchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.transitionMyPresence(context.supabase, context.userId, data);
  });

/**
 * Reads live team presence and daily attendance durations for Clinic Owners.
 */
export const getTeamPresenceOverviewFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((i: unknown) => teamPresenceQuerySchema.parse(i))
  .handler(async ({ data, context }) => {
    const s = await import("./attendance.server");
    return s.readTeamPresenceOverview(context.supabase, context.userId, data.clinicId, data.date);
  });

