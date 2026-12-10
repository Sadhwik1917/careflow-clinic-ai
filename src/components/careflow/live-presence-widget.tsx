import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { StatusBadge, type StatusTone } from "@/components/careflow/feedback";
import { supabase } from "@/integrations/supabase/client";
import { myPresenceQuery } from "@/lib/attendance-queries";
import {
  computePresenceDurations,
  formatDurationHMS,
  type AttendanceDisplayStatus,
  type PresenceStatus,
} from "@/lib/attendance";
import { formatTime12h } from "@/lib/appointments";
import { cn } from "@/lib/utils";

interface LivePresenceWidgetProps {
  userId: string;
  clinicId: string;
  isOnApprovedLeave?: boolean;
}

const presenceToneMap: Record<PresenceStatus, { label: string; badgeClass: string; dotClass: string }> = {
  AVAILABLE: {
    label: "Available",
    badgeClass:
      "bg-emerald-500/15 text-emerald-800 ring-emerald-600/20 dark:bg-emerald-500/20 dark:text-emerald-200 dark:ring-emerald-400/25",
    dotClass: "bg-emerald-600 dark:bg-emerald-400",
  },
  BUSY: {
    label: "Busy",
    badgeClass:
      "bg-rose-500/15 text-rose-800 ring-rose-600/20 dark:bg-rose-500/20 dark:text-rose-200 dark:ring-rose-400/25",
    dotClass: "bg-rose-600 dark:bg-rose-400",
  },
  AWAY: {
    label: "Away",
    badgeClass:
      "bg-amber-500/15 text-amber-800 ring-amber-600/20 dark:bg-amber-500/20 dark:text-amber-200 dark:ring-amber-400/25",
    dotClass: "bg-amber-600 dark:bg-amber-400",
  },
};

function attendanceBadgeInfo(status: AttendanceDisplayStatus): { tone: StatusTone; label: string } {
  if (status === "PRESENT") return { tone: "success", label: "Present" };
  if (status === "ABSENT") return { tone: "danger", label: "Absent" };
  return { tone: "neutral", label: "Not marked" };
}

export function LivePresenceWidget({
  userId,
  clinicId,
  isOnApprovedLeave = false,
}: LivePresenceWidgetProps) {
  const qc = useQueryClient();
  const { data: presence, dataUpdatedAt } = useQuery({
    ...myPresenceQuery(userId, clinicId),
    enabled: Boolean(userId) && Boolean(clinicId),
  });

  // Track server-to-client clock offset so live timers match server timestamps accurately
  const [tickNowMs, setTickNowMs] = React.useState<number>(() => Date.now());
  const clockOffsetRef = React.useRef<number>(0);

  React.useEffect(() => {
    if (!presence?.serverNow) return;
    const serverMs = Date.parse(presence.serverNow);
    if (!Number.isNaN(serverMs)) {
      const refClientMs = dataUpdatedAt > 0 ? dataUpdatedAt : Date.now();
      clockOffsetRef.current = serverMs - refClientMs;
      setTickNowMs(Date.now() + clockOffsetRef.current);
    }
  }, [presence?.serverNow, dataUpdatedAt]);

  React.useEffect(() => {
    const id = window.setInterval(() => {
      setTickNowMs(Date.now() + clockOffsetRef.current);
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Realtime sync if presence or attendance updates in another tab or by clinic owner
  React.useEffect(() => {
    if (!clinicId || !userId || typeof supabase.channel !== "function") return;
    const channel = supabase
      .channel(`member-presence-${clinicId}-${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "clinic_member_presence",
          filter: `clinic_id=eq.${clinicId}`,
        },
        () => {
          void qc.invalidateQueries({ queryKey: ["my-presence", userId, clinicId] });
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
          void qc.invalidateQueries({ queryKey: ["my-presence", userId, clinicId] });
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [clinicId, userId, qc]);

  const effectiveLeave = isOnApprovedLeave || Boolean(presence?.isOnApprovedLeave);
  const currentStatus: PresenceStatus = effectiveLeave
    ? "BUSY"
    : presence?.status ?? "AWAY";

  const durations = computePresenceDurations({
    closedAvailableSeconds: presence?.closedAvailableSeconds ?? 0,
    closedBusySeconds: presence?.closedBusySeconds ?? 0,
    closedAwaySeconds: presence?.closedAwaySeconds ?? 0,
    status: currentStatus,
    hasActiveSession: effectiveLeave ? false : Boolean(presence?.hasActiveSession),
    effectiveStartedAt: presence?.effectiveStartedAt ?? null,
    nowMs: tickNowMs,
  });

  const presenceMeta = presenceToneMap[currentStatus];
  const attendanceMeta = attendanceBadgeInfo(presence?.attendanceStatus ?? "UNRECORDED");
  const checkInLabel = presence?.checkInAt
    ? formatTime12h(presence.checkInAt, presence.timezone || "Asia/Kolkata")
    : null;

  return (
    <Card
      data-testid="live-presence-widget"
      className="rounded-lg border shadow-sm"
      aria-label="Today's attendance and live presence durations"
    >
      <CardContent className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Clock className="size-4" aria-hidden="true" />
          </span>

          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">Attendance:</span>
              <StatusBadge tone={attendanceMeta.tone}>{attendanceMeta.label}</StatusBadge>
              {checkInLabel && (
                <span className="text-[11px] text-muted-foreground">
                  Check-in {checkInLabel}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">Presence:</span>
              {effectiveLeave ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-purple-500/15 px-2 py-0.5 text-xs font-medium text-purple-800 ring-1 ring-inset ring-purple-600/20 dark:bg-purple-500/20 dark:text-purple-200">
                  <span className="size-1.5 rounded-full bg-purple-600 dark:bg-purple-400" />
                  On Leave
                </span>
              ) : (
                <span
                  data-testid="live-presence-status-label"
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
                    presenceMeta.badgeClass
                  )}
                >
                  <span className={cn("size-1.5 rounded-full", presenceMeta.dotClass)} />
                  {presenceMeta.label}
                </span>
              )}
              <span
                data-testid="live-presence-current-timer"
                className="font-mono text-sm font-semibold tabular-nums text-foreground"
                aria-label="Current status elapsed time"
              >
                {formatDurationHMS(durations.currentStatusSeconds)}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          <div className="rounded-md border bg-muted/30 px-2.5 py-1.5 text-center">
            <span className="block text-[10px] font-medium uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
              Available
            </span>
            <span
              data-testid="live-presence-available-total"
              className="font-mono text-xs font-semibold tabular-nums text-foreground"
            >
              {formatDurationHMS(durations.availableSeconds)}
            </span>
          </div>

          <div className="rounded-md border bg-muted/30 px-2.5 py-1.5 text-center">
            <span className="block text-[10px] font-medium uppercase tracking-wider text-rose-800 dark:text-rose-300">
              Busy
            </span>
            <span
              data-testid="live-presence-busy-total"
              className="font-mono text-xs font-semibold tabular-nums text-foreground"
            >
              {formatDurationHMS(durations.busySeconds)}
            </span>
          </div>

          <div className="rounded-md border bg-muted/30 px-2.5 py-1.5 text-center">
            <span className="block text-[10px] font-medium uppercase tracking-wider text-amber-800 dark:text-amber-300">
              Away
            </span>
            <span
              data-testid="live-presence-away-total"
              className="font-mono text-xs font-semibold tabular-nums text-foreground"
            >
              {formatDurationHMS(durations.awaySeconds)}
            </span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
