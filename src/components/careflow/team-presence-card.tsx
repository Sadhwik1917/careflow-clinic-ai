import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Stethoscope, Users, Activity } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { EmptyState, LoadingState, StatusBadge, type StatusTone } from "@/components/careflow/feedback";
import { supabase } from "@/integrations/supabase/client";
import { teamPresenceQuery } from "@/lib/attendance-queries";
import {
  computePresenceDurations,
  formatDurationHMS,
  type AttendanceDisplayStatus,
  type PresenceStatus,
} from "@/lib/attendance";
import { cn } from "@/lib/utils";

interface TeamPresenceCardProps {
  userId: string;
  clinicId: string;
}

type RoleFilter = "ALL" | "DOCTOR" | "STAFF";

const statusStyleMap: Record<PresenceStatus, { label: string; className: string; dotClass: string }> = {
  AVAILABLE: {
    label: "Available",
    className:
      "bg-emerald-500/15 text-emerald-800 ring-emerald-600/20 dark:bg-emerald-500/20 dark:text-emerald-200 dark:ring-emerald-400/25",
    dotClass: "bg-emerald-600 dark:bg-emerald-400",
  },
  BUSY: {
    label: "Busy",
    className:
      "bg-rose-500/15 text-rose-800 ring-rose-600/20 dark:bg-rose-500/20 dark:text-rose-200 dark:ring-rose-400/25",
    dotClass: "bg-rose-600 dark:bg-rose-400",
  },
  AWAY: {
    label: "Away",
    className:
      "bg-amber-500/15 text-amber-800 ring-amber-600/20 dark:bg-amber-500/20 dark:text-amber-200 dark:ring-amber-400/25",
    dotClass: "bg-amber-600 dark:bg-amber-400",
  },
};

function attendanceBadge(status: AttendanceDisplayStatus): { tone: StatusTone; label: string } {
  if (status === "PRESENT") return { tone: "success", label: "Present" };
  if (status === "ABSENT") return { tone: "danger", label: "Absent" };
  return { tone: "neutral", label: "Not marked" };
}

export function TeamPresenceCard({ userId, clinicId }: TeamPresenceCardProps) {
  const qc = useQueryClient();
  const [roleFilter, setRoleFilter] = React.useState<RoleFilter>("ALL");

  const { data, isLoading, isError, dataUpdatedAt } = useQuery({
    ...teamPresenceQuery(userId, clinicId),
    enabled: Boolean(userId) && Boolean(clinicId),
  });

  // Live 1-second tick synchronized to server time
  const [tickNowMs, setTickNowMs] = React.useState<number>(() => Date.now());
  const clockOffsetRef = React.useRef<number>(0);

  React.useEffect(() => {
    if (!data?.serverNow) return;
    const serverMs = Date.parse(data.serverNow);
    if (!Number.isNaN(serverMs)) {
      const refClientMs = dataUpdatedAt > 0 ? dataUpdatedAt : Date.now();
      clockOffsetRef.current = serverMs - refClientMs;
      setTickNowMs(Date.now() + clockOffsetRef.current);
    }
  }, [data?.serverNow, dataUpdatedAt]);

  React.useEffect(() => {
    const id = window.setInterval(() => {
      setTickNowMs(Date.now() + clockOffsetRef.current);
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Realtime subscription so owner sees team presence and attendance changes without reload
  React.useEffect(() => {
    if (!clinicId || typeof supabase.channel !== "function") return;
    const channel = supabase
      .channel(`owner-team-presence-${clinicId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "clinic_member_presence",
          filter: `clinic_id=eq.${clinicId}`,
        },
        () => {
          void qc.invalidateQueries({ queryKey: ["team-presence", userId, clinicId] });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "clinic_attendance",
          filter: `clinic_id=eq.${clinicId}`,
        },
        () => {
          void qc.invalidateQueries({ queryKey: ["team-presence", userId, clinicId] });
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [clinicId, userId, qc]);

  const members = React.useMemo(() => data?.members ?? [], [data?.members]);
  const filteredMembers = React.useMemo(() => {
    if (roleFilter === "ALL") return members;
    return members.filter((m) => m.role === roleFilter);
  }, [members, roleFilter]);

  const doctorCount = members.filter((m) => m.role === "DOCTOR").length;
  const staffCount = members.filter((m) => m.role === "STAFF").length;
  const presentCount = members.filter((m) => m.attendanceStatus === "PRESENT").length;

  return (
    <Card data-testid="team-presence-section" className="rounded-lg shadow-sm">
      <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-3 pb-3">
        <div>
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Activity className="size-4 text-primary" aria-hidden="true" />
            Team Presence &amp; Attendance
          </CardTitle>
          <CardDescription className="text-xs">
            {data?.clinicDate ? `${data.clinicDate} (${data.timezone}) · ` : ""}
            {presentCount} of {members.length} checked in today
          </CardDescription>
        </div>

        <Tabs value={roleFilter} onValueChange={(v) => setRoleFilter(v as RoleFilter)}>
          <TabsList className="h-8">
            <TabsTrigger value="ALL" className="px-2.5 text-xs">
              All ({members.length})
            </TabsTrigger>
            <TabsTrigger value="DOCTOR" className="px-2.5 text-xs">
              Doctors ({doctorCount})
            </TabsTrigger>
            <TabsTrigger value="STAFF" className="px-2.5 text-xs">
              Staff ({staffCount})
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </CardHeader>

      <CardContent>
        {isLoading ? (
          <LoadingState label="Loading team presence…" />
        ) : isError ? (
          <div className="rounded-md border border-destructive/20 bg-destructive/10 p-3 text-xs text-destructive">
            Could not load team presence and attendance.
          </div>
        ) : filteredMembers.length === 0 ? (
          <EmptyState
            title="No active team members"
            description="Invite doctors or staff to monitor live presence and daily attendance."
            icon={Users}
            className="min-h-32 py-4"
          />
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs">Member</TableHead>
                  <TableHead className="text-xs">Role</TableHead>
                  <TableHead className="text-xs">Status</TableHead>
                  <TableHead className="text-xs">Current</TableHead>
                  <TableHead className="text-xs">Available</TableHead>
                  <TableHead className="text-xs">Busy</TableHead>
                  <TableHead className="text-xs">Away</TableHead>
                  <TableHead className="text-xs text-right">Attendance</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredMembers.map((m) => {
                  const durations = computePresenceDurations({
                    closedAvailableSeconds: m.closedAvailableSeconds,
                    closedBusySeconds: m.closedBusySeconds,
                    closedAwaySeconds: m.closedAwaySeconds,
                    status: m.status,
                    hasActiveSession: m.hasActiveSession,
                    effectiveStartedAt: m.effectiveStartedAt,
                    nowMs: tickNowMs,
                  });
                  const statusStyle = statusStyleMap[m.status];
                  const attBadge = attendanceBadge(m.attendanceStatus);
                  const displayName =
                    m.role === "DOCTOR" && !/^dr\.?\s/i.test(m.displayName)
                      ? `Dr. ${m.displayName}`
                      : m.displayName;

                  return (
                    <TableRow key={`${m.role}-${m.id}`} className="text-xs">
                      <TableCell className="min-w-36 font-medium text-foreground">
                        <div className="flex items-center gap-2">
                          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
                            {m.role === "DOCTOR" ? (
                              <Stethoscope className="size-3.5" aria-hidden="true" />
                            ) : (
                              <Users className="size-3.5" aria-hidden="true" />
                            )}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate font-medium">{displayName}</p>
                            {m.specialization && (
                              <p className="truncate text-[10px] text-muted-foreground">
                                {m.specialization}
                              </p>
                            )}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground">
                        {m.role === "DOCTOR" ? "Doctor" : "Staff"}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {m.isOnApprovedLeave ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-purple-500/15 px-2 py-0.5 text-[11px] font-medium text-purple-800 ring-1 ring-inset ring-purple-600/20 dark:bg-purple-500/20 dark:text-purple-200">
                            <span className="size-1.5 rounded-full bg-purple-600 dark:bg-purple-400" />
                            On Leave
                          </span>
                        ) : (
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset",
                              statusStyle.className
                            )}
                          >
                            <span className={cn("size-1.5 rounded-full", statusStyle.dotClass)} />
                            {statusStyle.label}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono font-semibold tabular-nums text-foreground">
                        {formatDurationHMS(durations.currentStatusSeconds)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono tabular-nums text-foreground">
                        {formatDurationHMS(durations.availableSeconds)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono tabular-nums text-foreground">
                        {formatDurationHMS(durations.busySeconds)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono tabular-nums text-foreground">
                        {formatDurationHMS(durations.awaySeconds)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right">
                        <StatusBadge tone={attBadge.tone}>{attBadge.label}</StatusBadge>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
