import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { assertTeamOwner, resolveClinicMemberNameMap } from "./team.server";
import { getClinicMetadata, getAffectedAppointments } from "./appointments.server";
import {
  clinicLocalToUtc,
  getClinicDayUtcRange,
  getClinicLocalDate,
  type DoctorAvailabilityConfig,
} from "./appointments";
import type {
  AttendanceRecord,
  AttendanceSummary,
  AttendanceCounts,
  AttendanceMemberItem,
  AttendanceAnalyticsResult,
  AttendanceDayTrend,
  AttendanceDisplayStatus,
  MarkDoctorAbsentInput,
  RecordAttendanceInput,
  MemberPresenceSummary,
  PresenceStatus,
  TeamPresenceMemberItem,
  TeamPresenceOverview,
  TransitionPresenceInput,
} from "./attendance";

type Client = SupabaseClient<Database>;

export interface AffectedAppointmentSummary {
  id: string;
  scheduled_start: string;
  patient_name: string;
}

/** Asserts caller is an active clinic member (OWNER, DOCTOR, or STAFF) of an operational clinic. */
export async function assertClinicTeamMember(db: Client, userId: string, clinicId: string) {
  const [p, m, op] = await Promise.all([
    db.from("profiles").select("platform_role,status").eq("id", userId).maybeSingle(),
    db.from("clinic_members").select("role,status").eq("user_id", userId).eq("clinic_id", clinicId).maybeSingle(),
    db.rpc("clinic_is_operational", { p_clinic: clinicId }),
  ]);
  if (
    p.error ||
    m.error ||
    op.error ||
    p.data?.status !== "ACTIVE" ||
    m.data?.status !== "ACTIVE" ||
    op.data !== true ||
    !["OWNER", "DOCTOR", "STAFF"].includes(m.data?.role ?? "")
  ) {
    throw new Error("Attendance workspace is unavailable for this clinic.");
  }
}

/**
 * Mark a doctor absent for a specific date (emergency leave or no show).
 * Idempotently updates or inserts attendance, updates availability to BUSY,
 * detects affected appointments, and records an audit log.
 */
export async function markDoctorAbsent(
  db: Client,
  userId: string,
  input: MarkDoctorAbsentInput
): Promise<{
  record: AttendanceRecord;
  affectedAppointments: AffectedAppointmentSummary[];
  isCorrection: boolean;
}> {
  await assertTeamOwner(db, userId, input.clinicId);

  // 1. Fetch doctor profile
  const { data: doctor, error: docError } = await db
    .from("doctor_profiles")
    .select("id, user_id, specialization, availability")
    .eq("clinic_id", input.clinicId)
    .eq("id", input.doctorProfileId)
    .maybeSingle();

  if (docError || !doctor) {
    throw new Error("Doctor profile not found in this clinic.");
  }

  // 2. Check for existing attendance record (prevent duplicates)
  const { data: existing, error: findError } = await db
    .from("clinic_attendance")
    .select("*")
    .eq("clinic_id", input.clinicId)
    .eq("user_id", doctor.user_id)
    .eq("date", input.date)
    .maybeSingle();

  if (findError) {
    throw new Error("Could not check existing attendance record.");
  }

  let record: AttendanceRecord;
  let isCorrection = false;

  if (existing) {
    isCorrection = true;
    const { data: updated, error: updateError } = await db
      .from("clinic_attendance")
      .update({
        status: "ABSENT",
        reason: input.reason || "Unplanned absence / emergency leave",
        recorded_by: userId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id)
      .select("*")
      .single();

    if (updateError || !updated) {
      throw new Error("Could not update attendance record.");
    }
    record = updated;
  } else {
    const { data: inserted, error: insertError } = await db
      .from("clinic_attendance")
      .insert({
        clinic_id: input.clinicId,
        user_id: doctor.user_id,
        role: "DOCTOR",
        date: input.date,
        status: "ABSENT",
        reason: input.reason || "Unplanned absence / emergency leave",
        recorded_by: userId,
      })
      .select("*")
      .single();

    if (insertError || !inserted) {
      throw new Error("Could not record doctor absence.");
    }
    record = inserted;
  }

  // 3. Synchronize doctor availability daily override to BUSY
  const currentAvail = (doctor.availability && typeof doctor.availability === "object"
    ? (doctor.availability as Record<string, unknown>)
    : {}) as DoctorAvailabilityConfig;

  const nextOverrides = {
    ...(currentAvail.daily_overrides || {}),
    [input.date]: "BUSY" as const,
  };

  const nextAvail: DoctorAvailabilityConfig = {
    ...currentAvail,
    daily_overrides: nextOverrides,
  };

  await db
    .from("doctor_profiles")
    .update({ availability: nextAvail as unknown as never })
    .eq("clinic_id", input.clinicId)
    .eq("id", input.doctorProfileId);

  // 4. Retrieve affected appointments
  const affected = await getAffectedAppointments(db, input.clinicId, input.date, input.doctorProfileId);

  // 5. Audit log
  await db.from("audit_logs").insert({
    clinic_id: input.clinicId,
    user_id: userId,
    action: isCorrection ? "ATTENDANCE_CORRECTED" : "DOCTOR_MARKED_ABSENT",
    entity_type: "clinic_attendance",
    entity_id: record.id,
    metadata: {
      doctor_profile_id: input.doctorProfileId,
      target_user_id: doctor.user_id,
      date: input.date,
      status: "ABSENT",
      reason: input.reason,
      affected_appointments_count: affected.length,
      is_correction: isCorrection,
    },
  });

  return {
    record,
    affectedAppointments: affected.map((a) => {
      const p = a.patient
        ? `${a.patient.first_name} ${a.patient.last_name ?? ""}`.trim()
        : "Patient";
      return {
        id: a.id,
        scheduled_start: a.scheduled_start,
        patient_name: p,
      };
    }),
    isCorrection,
  };
}

/**
 * Record or correct attendance (Present or Absent) for a doctor or staff member.
 * Enforces uniqueness per (clinic_id, user_id, date) and updates audit trail.
 */
export async function recordAttendance(
  db: Client,
  userId: string,
  input: RecordAttendanceInput
): Promise<{ record: AttendanceRecord; isCorrection: boolean }> {
  await assertTeamOwner(db, userId, input.clinicId);

  // 1. Verify target user belongs to clinic
  const { data: member, error: memberError } = await db
    .from("clinic_members")
    .select("id, role, status")
    .eq("clinic_id", input.clinicId)
    .eq("user_id", input.userId)
    .maybeSingle();

  if (memberError || !member || member.role !== input.role) {
    throw new Error(`Member not found as active ${input.role.toLowerCase()} in this clinic.`);
  }

  // 2. Check for existing attendance record
  const { data: existing, error: findError } = await db
    .from("clinic_attendance")
    .select("*")
    .eq("clinic_id", input.clinicId)
    .eq("user_id", input.userId)
    .eq("date", input.date)
    .maybeSingle();

  if (findError) {
    throw new Error("Could not check existing attendance record.");
  }

  let record: AttendanceRecord;
  let isCorrection = false;

  if (existing) {
    isCorrection = true;
    const { data: updated, error: updateError } = await db
      .from("clinic_attendance")
      .update({
        status: input.status,
        reason: input.reason || null,
        recorded_by: userId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id)
      .select("*")
      .single();

    if (updateError || !updated) {
      throw new Error("Could not update attendance record.");
    }
    record = updated;
  } else {
    const { data: inserted, error: insertError } = await db
      .from("clinic_attendance")
      .insert({
        clinic_id: input.clinicId,
        user_id: input.userId,
        role: input.role,
        date: input.date,
        status: input.status,
        reason: input.reason || null,
        recorded_by: userId,
      })
      .select("*")
      .single();

    if (insertError || !inserted) {
      throw new Error("Could not record attendance.");
    }
    record = inserted;
  }

  // 3. If doctor, synchronize availability
  if (input.role === "DOCTOR") {
    const { data: doctor } = await db
      .from("doctor_profiles")
      .select("id, availability")
      .eq("clinic_id", input.clinicId)
      .eq("user_id", input.userId)
      .maybeSingle();

    if (doctor) {
      const currentAvail = (doctor.availability && typeof doctor.availability === "object"
        ? (doctor.availability as Record<string, unknown>)
        : {}) as DoctorAvailabilityConfig;

      const overrides = { ...(currentAvail.daily_overrides || {}) };

      if (input.status === "ABSENT") {
        overrides[input.date] = "BUSY";
      } else if (input.status === "PRESENT") {
        // If doctor was previously set BUSY for this date, revert it
        if (overrides[input.date] === "BUSY") {
          delete overrides[input.date];
        }
      }

      await db
        .from("doctor_profiles")
        .update({ availability: { ...currentAvail, daily_overrides: overrides } as unknown as never })
        .eq("clinic_id", input.clinicId)
        .eq("id", doctor.id);
    }
  }

  // 4. Audit log
  await db.from("audit_logs").insert({
    clinic_id: input.clinicId,
    user_id: userId,
    action: isCorrection ? "ATTENDANCE_CORRECTED" : "ATTENDANCE_RECORDED",
    entity_type: "clinic_attendance",
    entity_id: record.id,
    metadata: {
      target_user_id: input.userId,
      role: input.role,
      date: input.date,
      status: input.status,
      previous_status: existing?.status ?? null,
      reason: input.reason ?? null,
      is_correction: isCorrection,
    },
  });

  return { record, isCorrection };
}

/**
 * Reads attendance information for a specific date honestly.
 * Doctors and staff without an attendance record are reported as UNRECORDED,
 * never fabricated or assumed absent.
 */
export async function readAttendanceForDate(
  db: Client,
  userId: string,
  clinicId: string,
  dateStr?: string
): Promise<AttendanceSummary> {
  await assertClinicTeamMember(db, userId, clinicId);

  const { timezone } = await getClinicMetadata(db, clinicId);
  const targetDate = dateStr || getClinicLocalDate(new Date(), timezone);

  // 1. Fetch active clinic doctors and staff
  const [docRes, staffRes, attendanceRes, nameMap] = await Promise.all([
    db
      .from("doctor_profiles")
      .select("id, user_id, specialization, status")
      .eq("clinic_id", clinicId)
      .in("status", ["ACTIVE", "ON_LEAVE"]),
    db
      .from("clinic_members")
      .select("id, user_id, role, status")
      .eq("clinic_id", clinicId)
      .eq("role", "STAFF")
      .eq("status", "ACTIVE"),
    db
      .from("clinic_attendance")
      .select("*")
      .eq("clinic_id", clinicId)
      .eq("date", targetDate),
    resolveClinicMemberNameMap(db, clinicId),
  ]);

  if (docRes.error) throw new Error("Could not load doctor profiles.");
  if (staffRes.error) throw new Error("Could not load staff members.");
  if (attendanceRes.error) throw new Error("Could not load attendance records.");

  const attendanceMap = new Map<string, AttendanceRecord>();
  for (const a of attendanceRes.data ?? []) {
    attendanceMap.set(a.user_id, a as AttendanceRecord);
  }

  // 2. Build doctor attendance list
  const doctorRows: AttendanceMemberItem[] = (docRes.data ?? []).map((doc) => {
    const att = attendanceMap.get(doc.user_id);
    const displayName = nameMap.get(doc.user_id) || "Doctor";
    return {
      id: doc.id,
      user_id: doc.user_id,
      role: "DOCTOR" as const,
      display_name: displayName,
      specialization: doc.specialization,
      date: targetDate,
      status: (att?.status as "PRESENT" | "ABSENT") || "UNRECORDED",
      reason: att?.reason ?? null,
      attendance_id: att?.id ?? null,
      recorded_by: att?.recorded_by ?? null,
      updated_at: att?.updated_at ?? null,
    };
  });

  // 3. Build staff attendance list
  const staffRows: AttendanceMemberItem[] = (staffRes.data ?? []).map((staff) => {
    const att = attendanceMap.get(staff.user_id);
    const displayName = nameMap.get(staff.user_id) || "Staff member";
    return {
      id: staff.id,
      user_id: staff.user_id,
      role: "STAFF" as const,
      display_name: displayName,
      date: targetDate,
      status: (att?.status as "PRESENT" | "ABSENT") || "UNRECORDED",
      reason: att?.reason ?? null,
      attendance_id: att?.id ?? null,
      recorded_by: att?.recorded_by ?? null,
      updated_at: att?.updated_at ?? null,
    };
  });

  // 4. Calculate honest counts
  const calcCounts = (rows: AttendanceMemberItem[]): AttendanceCounts => {
    const present = rows.filter((r) => r.status === "PRESENT").length;
    const absent = rows.filter((r) => r.status === "ABSENT").length;
    const unrecorded = rows.filter((r) => r.status === "UNRECORDED").length;
    return {
      total: rows.length,
      present,
      absent,
      unrecorded,
    };
  };

  return {
    date: targetDate,
    timezone,
    doctors: calcCounts(doctorRows),
    staff: calcCounts(staffRows),
    doctorRows,
    staffRows,
  };
}

/**
 * Helper to offset a YYYY-MM-DD date string by a given number of days in UTC.
 */
export function shiftDateStr(dateStr: string, daysOffset: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + daysOffset);
  return d.toISOString().slice(0, 10);
}

/**
 * Calculates date range boundaries based on range preset or custom dates.
 * Preserves explicit date ranges when provided.
 */
export function resolveDateRange(
  range: "today" | "7d" | "30d" | "custom",
  todayStr: string,
  startDate?: string,
  endDate?: string
): { start: string; end: string } {
  // If explicit start and end dates are provided, preserve them regardless of range preset
  if (startDate && endDate) {
    const [start, end] = startDate <= endDate ? [startDate, endDate] : [endDate, startDate];
    return { start, end };
  }

  // Single day preset
  if (range === "today") {
    const single = startDate ?? endDate ?? todayStr;
    return { start: single, end: single };
  }

  // 7-day preset
  if (range === "7d") {
    if (endDate && !startDate) {
      return { start: shiftDateStr(endDate, -6), end: endDate };
    }
    if (startDate && !endDate) {
      return { start: startDate, end: shiftDateStr(startDate, 6) };
    }
    return { start: shiftDateStr(todayStr, -6), end: todayStr };
  }

  // 30-day preset
  if (range === "30d") {
    if (endDate && !startDate) {
      return { start: shiftDateStr(endDate, -29), end: endDate };
    }
    if (startDate && !endDate) {
      return { start: startDate, end: shiftDateStr(startDate, 29) };
    }
    return { start: shiftDateStr(todayStr, -29), end: todayStr };
  }

  // Custom preset with partial or no dates
  const single = startDate ?? endDate ?? todayStr;
  return { start: single, end: single };
}

/**
 * Generate all dates between start and end inclusive (YYYY-MM-DD).
 */
function enumerateDates(startStr: string, endStr: string): string[] {
  const dates: string[] = [];
  const current = new Date(startStr + "T00:00:00Z");
  const end = new Date(endStr + "T00:00:00Z");

  while (current <= end) {
    dates.push(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Reads attendance analytics across a date or date range.
 * Respects clinic boundaries and handles missing records honestly.
 */
export async function readAttendanceAnalytics(
  db: Client,
  userId: string,
  clinicId: string,
  range: "today" | "7d" | "30d" | "custom" = "today",
  startDate?: string,
  endDate?: string
): Promise<AttendanceAnalyticsResult> {
  await assertClinicTeamMember(db, userId, clinicId);

  const { timezone } = await getClinicMetadata(db, clinicId);
  const todayStr = getClinicLocalDate(new Date(), timezone);
  const { start, end } = resolveDateRange(range, todayStr, startDate, endDate);

  // 1. Fetch all attendance records in range for this clinic
  const [attendanceRes, docCountRes, staffCountRes, latestSummary] = await Promise.all([
    db
      .from("clinic_attendance")
      .select("date, role, status")
      .eq("clinic_id", clinicId)
      .gte("date", start)
      .lte("date", end),
    db
      .from("doctor_profiles")
      .select("id", { count: "exact", head: true })
      .eq("clinic_id", clinicId)
      .in("status", ["ACTIVE", "ON_LEAVE"]),
    db
      .from("clinic_members")
      .select("id", { count: "exact", head: true })
      .eq("clinic_id", clinicId)
      .eq("role", "STAFF")
      .eq("status", "ACTIVE"),
    readAttendanceForDate(db, userId, clinicId, end),
  ]);

  if (attendanceRes.error) throw new Error("Could not load attendance data.");

  const allDates = enumerateDates(start, end);
  const records = attendanceRes.data ?? [];

  // Group attendance by date
  const dateMap = new Map<
    string,
    { docPres: number; docAbs: number; staffPres: number; staffAbs: number }
  >();

  for (const d of allDates) {
    dateMap.set(d, { docPres: 0, docAbs: 0, staffPres: 0, staffAbs: 0 });
  }

  let totalDocPresent = 0;
  let totalDocAbsent = 0;
  let totalStaffPresent = 0;
  let totalStaffAbsent = 0;

  for (const r of records) {
    const entry = dateMap.get(r.date);
    if (!entry) continue;

    if (r.role === "DOCTOR") {
      if (r.status === "PRESENT") {
        entry.docPres += 1;
        totalDocPresent += 1;
      } else if (r.status === "ABSENT") {
        entry.docAbs += 1;
        totalDocAbsent += 1;
      }
    } else if (r.role === "STAFF") {
      if (r.status === "PRESENT") {
        entry.staffPres += 1;
        totalStaffPresent += 1;
      } else if (r.status === "ABSENT") {
        entry.staffAbs += 1;
        totalStaffAbsent += 1;
      }
    }
  }

  const dailyTrends: AttendanceDayTrend[] = allDates.map((date) => {
    const d = dateMap.get(date)!;
    return {
      date,
      doctorsPresent: d.docPres,
      doctorsAbsent: d.docAbs,
      staffPresent: d.staffPres,
      staffAbsent: d.staffAbs,
    };
  });

  return {
    range,
    startDate: start,
    endDate: end,
    totalDays: allDates.length,
    doctors: {
      totalMembers: docCountRes.count ?? 0,
      totalPresentCount: totalDocPresent,
      totalAbsentCount: totalDocAbsent,
    },
    staff: {
      totalMembers: staffCountRes.count ?? 0,
      totalPresentCount: totalStaffPresent,
      totalAbsentCount: totalStaffAbsent,
    },
    dailyTrends,
    latestSummary,
  };
}

/**
 * Asserts caller is an active DOCTOR or STAFF member of an operational clinic.
 */
export async function assertClinicPresenceMember(
  db: Client,
  userId: string,
  clinicId: string
): Promise<{ role: "DOCTOR" | "STAFF" }> {
  const [p, m, op] = await Promise.all([
    db.from("profiles").select("platform_role,status").eq("id", userId).maybeSingle(),
    db
      .from("clinic_members")
      .select("role,status")
      .eq("user_id", userId)
      .eq("clinic_id", clinicId)
      .maybeSingle(),
    db.rpc("clinic_is_operational", { p_clinic: clinicId }),
  ]);

  if (
    p.error ||
    m.error ||
    op.error ||
    p.data?.status !== "ACTIVE" ||
    p.data?.platform_role !== "USER" ||
    m.data?.status !== "ACTIVE" ||
    op.data !== true ||
    (m.data?.role !== "DOCTOR" && m.data?.role !== "STAFF")
  ) {
    throw new Error("Presence workspace is unavailable for this clinic.");
  }

  return { role: m.data.role };
}

export interface SplitIntervalSegment {
  clinicDate: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
}

/**
 * Splits a UTC interval [startedAtIso, endedAtIso) at clinic-timezone midnight boundaries
 * so durations are attributed to the exact clinic-local dates.
 */
export function splitIntervalByClinicDate(
  startedAtIso: string,
  endedAtIso: string,
  timeZone: string = "Asia/Kolkata"
): SplitIntervalSegment[] {
  const startMs = Date.parse(startedAtIso);
  const endMs = Date.parse(endedAtIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    return [];
  }

  const segments: SplitIntervalSegment[] = [];
  let currentDate = getClinicLocalDate(new Date(startMs), timeZone);
  const endDate = getClinicLocalDate(new Date(endMs - 1), timeZone);

  while (currentDate <= endDate) {
    const dayStartMs = clinicLocalToUtc(currentDate, "00:00", timeZone).getTime();
    const nextDate = shiftDateStr(currentDate, 1);
    const dayEndMs = clinicLocalToUtc(nextDate, "00:00", timeZone).getTime();

    const segStartMs = Math.max(startMs, dayStartMs);
    const segEndMs = Math.min(endMs, dayEndMs);

    if (segEndMs > segStartMs) {
      segments.push({
        clinicDate: currentDate,
        startedAt: new Date(segStartMs).toISOString(),
        endedAt: new Date(segEndMs).toISOString(),
        durationSeconds: Math.max(0, Math.round((segEndMs - segStartMs) / 1000)),
      });
    }

    currentDate = nextDate;
  }

  return segments;
}

function sumIntervalSeconds(
  intervals: Array<{ status: string; duration_seconds: number }>
): { available: number; busy: number; away: number } {
  let available = 0;
  let busy = 0;
  let away = 0;
  for (const row of intervals) {
    const secs = Math.max(0, Number(row.duration_seconds) || 0);
    if (row.status === "AVAILABLE") available += secs;
    else if (row.status === "BUSY") busy += secs;
    else if (row.status === "AWAY") away += secs;
  }
  return { available, busy, away };
}

/**
 * Reads the authenticated doctor or staff member's live presence state,
 * cumulative daily durations, and attendance status for today in the clinic's timezone.
 */
export async function readMyPresenceSummary(
  db: Client,
  userId: string,
  clinicId: string,
  now: Date = new Date()
): Promise<MemberPresenceSummary> {
  const { role } = await assertClinicPresenceMember(db, userId, clinicId);
  const { timezone } = await getClinicMetadata(db, clinicId);
  const clinicDate = getClinicLocalDate(now, timezone);
  const { start: dayStartIso } = getClinicDayUtcRange(clinicDate, timezone);
  const dayStartMs = Date.parse(dayStartIso);

  const [presenceRes, intervalsRes, attendanceRes, docRes] = await Promise.all([
    db
      .from("clinic_member_presence")
      .select("status, status_started_at, clinic_date")
      .eq("clinic_id", clinicId)
      .eq("user_id", userId)
      .maybeSingle(),
    db
      .from("clinic_presence_intervals")
      .select("status, duration_seconds")
      .eq("clinic_id", clinicId)
      .eq("user_id", userId)
      .eq("clinic_date", clinicDate),
    db
      .from("clinic_attendance")
      .select("status, check_in_at")
      .eq("clinic_id", clinicId)
      .eq("user_id", userId)
      .eq("date", clinicDate)
      .maybeSingle(),
    role === "DOCTOR"
      ? db
          .from("doctor_profiles")
          .select("availability")
          .eq("clinic_id", clinicId)
          .eq("user_id", userId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (presenceRes.error) throw new Error("Could not load member presence state.");
  if (intervalsRes.error) throw new Error("Could not load presence duration intervals.");
  if (attendanceRes.error) throw new Error("Could not load attendance record.");
  if (docRes.error) throw new Error("Could not load doctor profile.");

  const availConfig = (docRes.data?.availability && typeof docRes.data.availability === "object"
    ? (docRes.data.availability as Record<string, unknown>)
    : {}) as DoctorAvailabilityConfig;
  const isOnApprovedLeave = (availConfig.leaves ?? []).some(
    (l) => l.date === clinicDate && l.status === "APPROVED"
  );

  const closed = sumIntervalSeconds(intervalsRes.data ?? []);
  const presenceRow = presenceRes.data;

  let status: PresenceStatus = "AWAY";
  let hasActiveSession = false;
  let statusStartedAt: string | null = null;
  let effectiveStartedAt: string | null = null;

  // A member's session applies only to its clinic_date; every new clinic day defaults to AWAY starting at clinic-local midnight
  if (presenceRow && presenceRow.clinic_date === clinicDate) {
    const rawStatus = presenceRow.status;
    if (rawStatus === "AVAILABLE" || rawStatus === "BUSY" || rawStatus === "AWAY") {
      status = rawStatus;
      hasActiveSession = true;
      statusStartedAt = presenceRow.status_started_at;
      const startMs = Date.parse(presenceRow.status_started_at);
      effectiveStartedAt = !Number.isNaN(startMs)
        ? new Date(Math.max(startMs, dayStartMs)).toISOString()
        : presenceRow.status_started_at;
    }
  } else {
    // New clinic day or first-time presence: defaults to AWAY starting at clinic-local midnight
    status = "AWAY";
    hasActiveSession = true;
    statusStartedAt = dayStartIso;
    effectiveStartedAt = dayStartIso;
  }

  return {
    clinicId,
    userId,
    role,
    clinicDate,
    timezone,
    status: isOnApprovedLeave ? "BUSY" : status,
    hasActiveSession: isOnApprovedLeave ? false : hasActiveSession,
    isOnApprovedLeave,
    statusStartedAt: isOnApprovedLeave ? null : statusStartedAt,
    effectiveStartedAt: isOnApprovedLeave ? null : effectiveStartedAt,
    serverNow: now.toISOString(),
    closedAvailableSeconds: closed.available,
    closedBusySeconds: closed.busy,
    closedAwaySeconds: closed.away,
    attendanceStatus: (attendanceRes.data?.status as AttendanceDisplayStatus) || "UNRECORDED",
    checkInAt: attendanceRes.data?.check_in_at ?? null,
  };
}

/**
 * Transitions the authenticated doctor or staff member's presence status atomically
 * via the transition_member_presence Postgres RPC.
 */
export async function transitionMyPresence(
  db: Client,
  userId: string,
  input: TransitionPresenceInput
): Promise<MemberPresenceSummary> {
  await assertClinicPresenceMember(db, userId, input.clinicId);

  const rpcArgs: Database["public"]["Functions"]["transition_member_presence"]["Args"] = {
    p_clinic_id: input.clinicId,
    p_expected_status: input.expectedStatus ?? null,
    p_new_status: input.status,
  };

  const { data, error } = await db.rpc("transition_member_presence", rpcArgs);
  if (error || !data || typeof data !== "object") {
    throw new Error(error?.message || "Could not update presence status.");
  }

  const res = data as {
    clinic_id?: unknown;
    user_id?: unknown;
    role?: unknown;
    clinic_date?: unknown;
    timezone?: unknown;
    status?: unknown;
    status_started_at?: unknown;
    effective_started_at?: unknown;
    server_now?: unknown;
    available_seconds?: unknown;
    busy_seconds?: unknown;
    away_seconds?: unknown;
    attendance_status?: unknown;
    check_in_at?: unknown;
  };
  return {
    clinicId: String(res.clinic_id ?? input.clinicId),
    userId: String(res.user_id ?? userId),
    role: (res.role === "STAFF" ? "STAFF" : "DOCTOR") as "DOCTOR" | "STAFF",
    clinicDate: String(res.clinic_date ?? ""),
    timezone: String(res.timezone ?? "Asia/Kolkata"),
    status: (res.status as PresenceStatus) ?? input.status,
    hasActiveSession: true,
    isOnApprovedLeave: false,
    statusStartedAt: typeof res.status_started_at === "string" ? res.status_started_at : null,
    effectiveStartedAt:
      typeof res.effective_started_at === "string" ? res.effective_started_at : null,
    serverNow:
      typeof res.server_now === "string" ? res.server_now : new Date().toISOString(),
    closedAvailableSeconds: Number(res.available_seconds) || 0,
    closedBusySeconds: Number(res.busy_seconds) || 0,
    closedAwaySeconds: Number(res.away_seconds) || 0,
    attendanceStatus: (res.attendance_status as AttendanceDisplayStatus) || "UNRECORDED",
    checkInAt: typeof res.check_in_at === "string" ? res.check_in_at : null,
  };
}

/**
 * Reads live team presence and daily attendance durations for Clinic Owners.
 * Strictly owner-authorized and clinic-scoped.
 */
export async function readTeamPresenceOverview(
  db: Client,
  userId: string,
  clinicId: string,
  dateStr?: string,
  now: Date = new Date()
): Promise<TeamPresenceOverview> {
  await assertTeamOwner(db, userId, clinicId);

  const { timezone } = await getClinicMetadata(db, clinicId);
  const todayStr = getClinicLocalDate(now, timezone);
  const clinicDate = dateStr || todayStr;
  const { start: dayStartIso } = getClinicDayUtcRange(clinicDate, timezone);
  const dayStartMs = Date.parse(dayStartIso);

  const [docRes, staffRes, presenceRes, intervalsRes, attendanceRes, nameMap] = await Promise.all([
    db
      .from("doctor_profiles")
      .select("id, user_id, specialization, status, availability")
      .eq("clinic_id", clinicId)
      .in("status", ["ACTIVE", "ON_LEAVE"]),
    db
      .from("clinic_members")
      .select("id, user_id, role, status")
      .eq("clinic_id", clinicId)
      .eq("role", "STAFF")
      .eq("status", "ACTIVE"),
    db
      .from("clinic_member_presence")
      .select("user_id, role, status, status_started_at, clinic_date")
      .eq("clinic_id", clinicId),
    db
      .from("clinic_presence_intervals")
      .select("user_id, status, duration_seconds")
      .eq("clinic_id", clinicId)
      .eq("clinic_date", clinicDate),
    db
      .from("clinic_attendance")
      .select("user_id, status, check_in_at")
      .eq("clinic_id", clinicId)
      .eq("date", clinicDate),
    resolveClinicMemberNameMap(db, clinicId),
  ]);

  if (docRes.error) throw new Error("Could not load clinic doctors.");
  if (staffRes.error) throw new Error("Could not load clinic staff.");
  if (presenceRes.error) throw new Error("Could not load team presence.");
  if (intervalsRes.error) throw new Error("Could not load presence duration intervals.");
  if (attendanceRes.error) throw new Error("Could not load attendance records.");

  const presenceMap = new Map<
    string,
    { status: PresenceStatus; status_started_at: string; clinic_date: string }
  >();
  for (const p of presenceRes.data ?? []) {
    if (p.status === "AVAILABLE" || p.status === "BUSY" || p.status === "AWAY") {
      presenceMap.set(p.user_id, {
        status: p.status,
        status_started_at: p.status_started_at,
        clinic_date: p.clinic_date,
      });
    }
  }

  const intervalBuckets = new Map<string, Array<{ status: string; duration_seconds: number }>>();
  for (const row of intervalsRes.data ?? []) {
    const list = intervalBuckets.get(row.user_id) ?? [];
    list.push({ status: row.status, duration_seconds: row.duration_seconds });
    intervalBuckets.set(row.user_id, list);
  }

  const attendanceMap = new Map<string, { status: AttendanceDisplayStatus; check_in_at: string | null }>();
  for (const a of attendanceRes.data ?? []) {
    attendanceMap.set(a.user_id, {
      status: (a.status as AttendanceDisplayStatus) || "UNRECORDED",
      check_in_at: a.check_in_at ?? null,
    });
  }

  const buildMemberItem = (params: {
    id: string;
    userId: string;
    role: "DOCTOR" | "STAFF";
    displayName: string;
    specialization?: string | null;
    isOnApprovedLeave?: boolean;
  }): TeamPresenceMemberItem => {
    const closed = sumIntervalSeconds(intervalBuckets.get(params.userId) ?? []);
    const att = attendanceMap.get(params.userId);
    const p = presenceMap.get(params.userId);
    const isOnApprovedLeave = Boolean(params.isOnApprovedLeave);

    let closedAvailable = closed.available;
    let closedBusy = closed.busy;
    let closedAway = closed.away;

    // When inspecting a past clinic day before the member transitions on a new day,
    // include the unclosed tail capped strictly at that day's clinic-local midnight boundary.
    if (clinicDate < todayStr && p && p.clinic_date === clinicDate) {
      const startMs = Date.parse(p.status_started_at);
      const nextMidnightMs = clinicLocalToUtc(
        shiftDateStr(clinicDate, 1),
        "00:00",
        timezone
      ).getTime();
      if (!Number.isNaN(startMs) && !Number.isNaN(nextMidnightMs) && nextMidnightMs > startMs) {
        const tailSecs = Math.max(0, Math.round((nextMidnightMs - startMs) / 1000));
        if (p.status === "AVAILABLE") closedAvailable += tailSecs;
        else if (p.status === "BUSY") closedBusy += tailSecs;
        else if (p.status === "AWAY") closedAway += tailSecs;
      }
    }

    let status: PresenceStatus = "AWAY";
    let hasActiveSession = false;
    let statusStartedAt: string | null = null;
    let effectiveStartedAt: string | null = null;

    // Every new clinic day defaults to AWAY starting at clinic-local midnight
    if (!isOnApprovedLeave && clinicDate === todayStr) {
      if (p && p.clinic_date === clinicDate) {
        status = p.status;
        hasActiveSession = true;
        statusStartedAt = p.status_started_at;
        const startMs = Date.parse(p.status_started_at);
        effectiveStartedAt = !Number.isNaN(startMs)
          ? new Date(Math.max(startMs, dayStartMs)).toISOString()
          : p.status_started_at;
      } else {
        status = "AWAY";
        hasActiveSession = true;
        statusStartedAt = dayStartIso;
        effectiveStartedAt = dayStartIso;
      }
    } else if (isOnApprovedLeave) {
      status = "BUSY";
    }

    return {
      id: params.id,
      userId: params.userId,
      role: params.role,
      displayName: params.displayName,
      specialization: params.specialization ?? null,
      status,
      hasActiveSession,
      isOnApprovedLeave,
      statusStartedAt,
      effectiveStartedAt,
      closedAvailableSeconds: closedAvailable,
      closedBusySeconds: closedBusy,
      closedAwaySeconds: closedAway,
      attendanceStatus: att?.status ?? "UNRECORDED",
      checkInAt: att?.check_in_at ?? null,
    };
  };

  const doctorMembers: TeamPresenceMemberItem[] = (docRes.data ?? []).map((doc) => {
    const availConfig = (doc.availability && typeof doc.availability === "object"
      ? (doc.availability as Record<string, unknown>)
      : {}) as DoctorAvailabilityConfig;
    const isOnApprovedLeave = (availConfig.leaves ?? []).some(
      (l) => l.date === clinicDate && l.status === "APPROVED"
    );
    return buildMemberItem({
      id: doc.id,
      userId: doc.user_id,
      role: "DOCTOR",
      displayName: nameMap.get(doc.user_id) || "Doctor",
      specialization: doc.specialization,
      isOnApprovedLeave,
    });
  });

  const staffMembers: TeamPresenceMemberItem[] = (staffRes.data ?? []).map((staff) =>
    buildMemberItem({
      id: staff.id,
      userId: staff.user_id,
      role: "STAFF",
      displayName: nameMap.get(staff.user_id) || "Staff member",
    })
  );

  return {
    clinicId,
    clinicDate,
    timezone,
    serverNow: now.toISOString(),
    members: [...doctorMembers, ...staffMembers],
  };
}
