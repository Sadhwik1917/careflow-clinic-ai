import { useState } from "react";
import { LogOut, Check, Loader2 } from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn, initials } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { myDoctorProfileQuery, clinicHoursQuery } from "@/lib/appointment-queries";
import { myPresenceQuery } from "@/lib/attendance-queries";
import { transitionMyPresenceFn } from "@/lib/attendance.functions";
import {
  getClinicLocalDate,
  type DoctorAvailabilityConfig,
  type DoctorLeaveItem,
} from "@/lib/appointments";
import { isValidPresenceTransition, type PresenceStatus } from "@/lib/attendance";

interface PresenceOption {
  value: PresenceStatus;
  label: string;
  description: string;
  dotClass: string;
}

const PRESENCE_OPTIONS: PresenceOption[] = [
  {
    value: "AVAILABLE",
    label: "Available",
    description: "Present at clinic & ready for work",
    dotClass: "bg-emerald-500 dark:bg-emerald-400",
  },
  {
    value: "BUSY",
    label: "Busy",
    description: "Present at clinic but occupied",
    dotClass: "bg-rose-500 dark:bg-rose-400",
  },
  {
    value: "AWAY",
    label: "Away",
    description: "Temporarily stepped out or off-duty",
    dotClass: "bg-amber-500 dark:bg-amber-400",
  },
];

function useSafeQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

function useMemberPresenceState({
  clinicId,
  userId,
  role,
}: {
  clinicId: string;
  userId?: string;
  role: "DOCTOR" | "STAFF";
}) {
  const { data: clinicHoursData } = useQuery(clinicHoursQuery(userId ?? "", clinicId));
  const timeZone = clinicHoursData?.timezone || "Asia/Kolkata";
  const todayStr = getClinicLocalDate(new Date(), timeZone);

  const { data: presenceData } = useQuery({
    ...myPresenceQuery(userId ?? "", clinicId),
    enabled: Boolean(clinicId) && Boolean(userId),
  });

  const { data: doctorProfile } = useQuery({
    ...myDoctorProfileQuery(clinicId),
    enabled: role === "DOCTOR" && Boolean(clinicId),
  });

  const avail = (doctorProfile?.availability && typeof doctorProfile.availability === "object"
    ? (doctorProfile.availability as Record<string, unknown>)
    : {}) as DoctorAvailabilityConfig;
  const leaves: DoctorLeaveItem[] = avail.leaves || [];
  const isLeaveToday =
    role === "DOCTOR" &&
    (Boolean(presenceData?.isOnApprovedLeave) ||
      leaves.some((l) => l.date === todayStr && l.status === "APPROVED"));

  // Default to AWAY when there is no active presence session for the current clinic day
  const currentStatus: PresenceStatus = isLeaveToday
    ? "BUSY"
    : presenceData?.status ?? "AWAY";

  return { currentStatus, isLeaveToday, presenceData };
}

function MemberPresenceBadgeInner({
  clinicId,
  userId,
  role,
}: {
  clinicId: string;
  userId?: string;
  role: "DOCTOR" | "STAFF";
}) {
  const { currentStatus, isLeaveToday } = useMemberPresenceState({
    clinicId,
    role,
    ...(userId !== undefined ? { userId } : {}),
  });

  return (
    <span
      data-testid={role === "DOCTOR" ? "doctor-presence-indicator" : "staff-presence-indicator"}
      className={cn(
        "absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-background",
        isLeaveToday
          ? "bg-purple-500"
          : currentStatus === "AVAILABLE"
            ? "bg-emerald-500"
            : currentStatus === "AWAY"
              ? "bg-amber-500"
              : "bg-rose-500"
      )}
      title={isLeaveToday ? "On Approved Leave" : currentStatus}
      aria-hidden="true"
    />
  );
}

function MemberPresenceBadge({
  clinicId,
  userId,
  role,
}: {
  clinicId: string;
  userId?: string;
  role: "DOCTOR" | "STAFF";
}) {
  const qc = useSafeQueryClient();
  if (!qc) return null;
  return (
    <MemberPresenceBadgeInner
      clinicId={clinicId}
      role={role}
      {...(userId !== undefined ? { userId } : {})}
    />
  );
}

function MemberPresenceSectionInner({
  clinicId,
  userId,
  role,
  qc,
}: {
  clinicId: string;
  userId?: string;
  role: "DOCTOR" | "STAFF";
  qc: ReturnType<typeof useQueryClient>;
}) {
  const transitionPresenceFn = useServerFn(transitionMyPresenceFn);
  const [pendingTarget, setPendingTarget] = useState<PresenceStatus | null>(null);

  const { currentStatus, isLeaveToday } = useMemberPresenceState({
    clinicId,
    role,
    ...(userId !== undefined ? { userId } : {}),
  });

  const transitionMutation = useMutation({
    mutationFn: async (status: PresenceStatus) => {
      return transitionPresenceFn({
        data: {
          clinicId,
          status,
          expectedStatus: currentStatus,
        },
      });
    },
    onMutate: (target) => {
      setPendingTarget(target);
    },
    onSuccess: (res) => {
      const opt = PRESENCE_OPTIONS.find((o) => o.value === res.status);
      toast.success(`Status updated to ${opt?.label ?? res.status}.`);
      qc.setQueryData(["my-presence", userId ?? "", clinicId], res);
      qc.invalidateQueries({ queryKey: ["my-presence", userId ?? "", clinicId] });
      qc.invalidateQueries({ queryKey: ["team-presence"] });
      qc.invalidateQueries({ queryKey: ["attendance-date"] });
      qc.invalidateQueries({ queryKey: ["attendance-analytics"] });
      if (role === "DOCTOR") {
        qc.invalidateQueries({ queryKey: ["my-doctor-profile", clinicId] });
        qc.invalidateQueries({ queryKey: ["doctor-availability", clinicId] });
        qc.invalidateQueries({ queryKey: ["clinic-queue-doctors", clinicId] });
      }
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not update presence status.");
      qc.invalidateQueries({ queryKey: ["my-presence", userId ?? "", clinicId] });
    },
    onSettled: () => {
      setPendingTarget(null);
    },
  });

  const handleStatusChange = (newStatus: PresenceStatus) => {
    if (transitionMutation.isPending) return;
    if (!isValidPresenceTransition(currentStatus, newStatus)) return;
    transitionMutation.mutate(newStatus);
  };

  return (
    <>
      <DropdownMenuSeparator />
      <div className="p-2 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {role === "DOCTOR" ? "Availability" : "Presence"}
            </span>
            {isLeaveToday ? (
              <span className="inline-flex items-center rounded-full bg-purple-500/15 px-1.5 py-0.5 text-[10px] font-medium text-purple-800 dark:bg-purple-500/20 dark:text-purple-200">
                On Leave
              </span>
            ) : (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                  currentStatus === "AVAILABLE"
                    ? "bg-emerald-500/15 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200"
                    : currentStatus === "AWAY"
                      ? "bg-amber-500/15 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200"
                      : "bg-rose-500/15 text-rose-800 dark:bg-rose-500/20 dark:text-rose-200"
                )}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    currentStatus === "AVAILABLE"
                      ? "bg-emerald-600 dark:bg-emerald-400"
                      : currentStatus === "AWAY"
                        ? "bg-amber-600 dark:bg-amber-400"
                        : "bg-rose-600 dark:bg-rose-400"
                  )}
                />
                {currentStatus === "AVAILABLE"
                  ? "Available"
                  : currentStatus === "AWAY"
                    ? "Away"
                    : "Busy"}
              </span>
            )}
          </div>
          {transitionMutation.isPending && (
            <Loader2 className="size-3 animate-spin text-muted-foreground" />
          )}
        </div>

        {isLeaveToday ? (
          <div className="rounded-md border border-purple-500/25 bg-purple-500/10 p-2 text-xs text-purple-900 dark:text-purple-200">
            <p className="font-medium">Approved leave active for today</p>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              Approved leave takes precedence over daily presence.
            </p>
          </div>
        ) : (
          <div
            role="radiogroup"
            aria-label={role === "DOCTOR" ? "Doctor availability status" : "Staff presence status"}
            className="grid grid-cols-1 gap-1"
          >
            {PRESENCE_OPTIONS.map((opt) => {
              const isSelected = currentStatus === opt.value;
              const isAllowed = isValidPresenceTransition(currentStatus, opt.value);
              const isDisabled = transitionMutation.isPending || isSelected || !isAllowed;
              const isUpdatingThis = transitionMutation.isPending && pendingTarget === opt.value;

              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-label={opt.label}
                  aria-checked={isSelected}
                  disabled={isDisabled}
                  onClick={() => handleStatusChange(opt.value)}
                  title={
                    !isSelected && !isAllowed
                      ? "Check in as Available first"
                      : opt.description
                  }
                  className={cn(
                    "group flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                    isSelected
                      ? "bg-accent font-medium text-accent-foreground"
                      : isAllowed
                        ? "text-foreground/80 hover:bg-muted hover:text-foreground"
                        : "text-muted-foreground/60 cursor-not-allowed",
                    transitionMutation.isPending && "opacity-60 cursor-not-allowed"
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "size-2.5 rounded-full ring-2 ring-transparent transition-all",
                        opt.dotClass,
                        isSelected && "ring-background"
                      )}
                    />
                    <div>
                      <p className={cn("font-medium", isAllowed || isSelected ? "text-foreground" : "text-muted-foreground")}>
                        {opt.label}
                      </p>
                      <p className="text-[10px] text-muted-foreground leading-tight">
                        {!isSelected && !isAllowed
                          ? "Check in first"
                          : opt.description}
                      </p>
                    </div>
                  </div>
                  {isUpdatingThis ? (
                    <Loader2 className="size-3.5 animate-spin text-primary shrink-0" />
                  ) : (
                    isSelected && <Check className="size-3.5 text-primary shrink-0" />
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

function MemberPresenceSection({
  clinicId,
  userId,
  role,
}: {
  clinicId: string;
  userId?: string;
  role: "DOCTOR" | "STAFF";
}) {
  const qc = useSafeQueryClient();
  if (!qc) return null;
  return (
    <MemberPresenceSectionInner
      clinicId={clinicId}
      role={role}
      qc={qc}
      {...(userId !== undefined ? { userId } : {})}
    />
  );
}

export interface UserMenuProps {
  name: string;
  email: string | null;
  onSignOut: () => void;
  role?: string;
  clinicId?: string | null;
  userId?: string;
  defaultOpen?: boolean;
}

export function UserMenu({
  name,
  email,
  onSignOut,
  role,
  clinicId,
  userId,
  defaultOpen,
}: UserMenuProps) {
  const presenceRole =
    (role === "DOCTOR" || role === "STAFF") && Boolean(clinicId) ? role : null;

  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger
        aria-label={`Account menu for ${name}`}
        className="relative rounded-full outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        <Avatar className="size-9 border">
          <AvatarFallback className="bg-accent text-xs font-semibold text-accent-foreground">
            {initials(name)}
          </AvatarFallback>
        </Avatar>
        {presenceRole && (
          <MemberPresenceBadge
            clinicId={clinicId!}
            role={presenceRole}
            {...(userId !== undefined ? { userId } : {})}
          />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className="w-max min-w-56 max-w-[min(22rem,calc(100vw-1.5rem))]"
      >
        <DropdownMenuLabel className="font-normal">
          <p className="break-words text-sm font-semibold">{name}</p>
          {email && email !== name && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={email}>
              {email}
            </p>
          )}
        </DropdownMenuLabel>

        {presenceRole && (
          <MemberPresenceSection
            clinicId={clinicId!}
            role={presenceRole}
            {...(userId !== undefined ? { userId } : {})}
          />
        )}

        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onSignOut} className="gap-2">
          <LogOut className="size-4" aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
