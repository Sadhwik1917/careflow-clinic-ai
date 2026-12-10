import { queryOptions } from "@tanstack/react-query";
import {
  getAttendanceForDateFn,
  getAttendanceAnalyticsFn,
  getMyPresenceSummaryFn,
  getTeamPresenceOverviewFn,
} from "./attendance.functions";
import type { AttendanceRange } from "./attendance";

export const attendanceForDateQuery = (userId: string, clinicId: string, date?: string) =>
  queryOptions({
    queryKey: ["attendance-date", userId, clinicId, date ?? "today"],
    queryFn: () => getAttendanceForDateFn({ data: { clinicId, date } }),
    staleTime: 30_000,
  });

export const attendanceAnalyticsQuery = (
  userId: string,
  clinicId: string,
  range: AttendanceRange = "today",
  startDate?: string,
  endDate?: string
) =>
  queryOptions({
    queryKey: ["attendance-analytics", userId, clinicId, range, startDate ?? "", endDate ?? ""],
    queryFn: () =>
      getAttendanceAnalyticsFn({
        data: {
          clinicId,
          range,
          startDate,
          endDate,
        },
      }),
    staleTime: 30_000,
  });

export const myPresenceQuery = (userId: string, clinicId: string) =>
  queryOptions({
    queryKey: ["my-presence", userId, clinicId],
    queryFn: () => getMyPresenceSummaryFn({ data: { clinicId } }),
    staleTime: 10_000,
    refetchInterval: 30_000,
  });

export const teamPresenceQuery = (userId: string, clinicId: string, date?: string) =>
  queryOptions({
    queryKey: ["team-presence", userId, clinicId, date ?? "today"],
    queryFn: () => getTeamPresenceOverviewFn({ data: { clinicId, date } }),
    staleTime: 10_000,
    refetchInterval: 15_000,
  });

