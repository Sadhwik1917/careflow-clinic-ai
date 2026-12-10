import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loader2, AlertCircle, CalendarOff, Clock, CheckCircle2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusBadge } from "@/components/careflow/feedback";
import { DatePicker } from "@/components/careflow/date-picker";
import { toast } from "@/lib/toast";
import { requestDoctorLeaveFn } from "@/lib/appointments.functions";
import { myDoctorProfileQuery, clinicHoursQuery } from "@/lib/appointment-queries";
import {
  getClinicLocalDate,
  type DoctorLeaveItem,
  type DoctorAvailabilityConfig,
} from "@/lib/appointments";

export interface DoctorLeaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clinicId: string;
  userId: string;
}

export function DoctorLeaveDialog({
  open,
  onOpenChange,
  clinicId,
  userId,
}: DoctorLeaveDialogProps) {
  const qc = useQueryClient();
  const requestLeaveFn = useServerFn(requestDoctorLeaveFn);

  // Clinic timezone
  const { data: clinicHoursData } = useQuery(clinicHoursQuery(userId, clinicId));
  const timeZone = clinicHoursData?.timezone || "Asia/Kolkata";
  const todayStr = getClinicLocalDate(new Date(), timeZone);

  // Doctor's profile containing existing leaves
  const { data: doctorProfile } = useQuery(myDoctorProfileQuery(clinicId));

  const [leaveDate, setLeaveDate] = useState<string>(todayStr);
  const [leaveReason, setLeaveReason] = useState<string>("");

  const avail = (doctorProfile?.availability && typeof doctorProfile.availability === "object"
    ? (doctorProfile.availability as Record<string, unknown>)
    : {}) as DoctorAvailabilityConfig;

  const leaves: DoctorLeaveItem[] = avail.leaves || [];

  // Sort leaves by date descending
  const sortedLeaves = [...leaves].sort((a, b) => b.date.localeCompare(a.date));

  // Check for duplicate leave for the currently selected date
  const duplicateLeave = leaves.find(
    (l) => l.date === leaveDate && (l.status === "PENDING" || l.status === "APPROVED")
  );

  const requestLeaveMutation = useMutation({
    mutationFn: async () => {
      if (duplicateLeave) {
        throw new Error(
          `A leave request for ${leaveDate} has already been submitted (${duplicateLeave.status.toLowerCase()}).`
        );
      }
      return requestLeaveFn({
        data: {
          clinicId,
          doctorProfileId: "00000000-0000-0000-0000-000000000000",
          date: leaveDate,
          reason: leaveReason.trim() || null,
        },
      });
    },
    onSuccess: () => {
      toast.success(`Leave request submitted for ${leaveDate}.`);
      onOpenChange(false);
      setLeaveReason("");
      qc.invalidateQueries({ queryKey: ["my-doctor-profile", clinicId] });
      qc.invalidateQueries({ queryKey: ["doctor-availability", clinicId] });
      qc.invalidateQueries({ queryKey: ["clinic-doctor-leaves", clinicId] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not submit leave request.");
    },
  });

  const isSubmitDisabled =
    requestLeaveMutation.isPending || !leaveDate || Boolean(duplicateLeave);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <span className="flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary">
              <CalendarOff className="size-4" />
            </span>
            <DialogTitle>Apply for Planned Leave</DialogTitle>
          </div>
          <DialogDescription>
            Submit your planned leave request to the clinic owner for approval. Approved leave
            automatically pauses new slot bookings on the designated date.
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!isSubmitDisabled) {
              requestLeaveMutation.mutate();
            }
          }}
          className="space-y-4 py-2"
        >
          <div className="space-y-1.5">
            <Label htmlFor="leave-date-picker">Leave Date</Label>
            <DatePicker
              value={leaveDate}
              onChange={(d) => setLeaveDate(d)}
              minDate={todayStr}
              timeZone={timeZone}
            />
          </div>

          {duplicateLeave && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
            >
              <AlertCircle className="size-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <div>
                <p className="font-semibold">Duplicate leave request</p>
                <p className="mt-0.5">
                  You already have a {duplicateLeave.status.toLowerCase()} leave request for {leaveDate}.
                  Please select another date.
                </p>
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="leave-reason">Reason (Optional)</Label>
            <Input
              id="leave-reason"
              placeholder="e.g. Medical conference, personal..."
              value={leaveReason}
              onChange={(e) => setLeaveReason(e.target.value)}
              maxLength={200}
            />
          </div>

          {/* Existing leave status / history if any exist */}
          {sortedLeaves.length > 0 && (
            <div className="border-t pt-3 mt-4">
              <Label className="text-xs text-muted-foreground font-medium uppercase tracking-wider block mb-2">
                Your Recent Leave Requests
              </Label>
              <div className="max-h-36 overflow-y-auto divide-y rounded-md border text-xs">
                {sortedLeaves.slice(0, 5).map((l) => (
                  <div key={l.id} className="flex items-center justify-between p-2">
                    <div>
                      <span className="font-medium text-foreground">{l.date}</span>
                      {l.reason && (
                        <p className="text-[11px] text-muted-foreground truncate max-w-48">
                          {l.reason}
                        </p>
                      )}
                    </div>
                    <StatusBadge
                      tone={
                        l.status === "APPROVED"
                          ? "success"
                          : l.status === "REJECTED"
                            ? "danger"
                            : "warning"
                      }
                    >
                      {l.status === "APPROVED"
                        ? "Approved"
                        : l.status === "REJECTED"
                          ? "Rejected"
                          : "Pending"}
                    </StatusBadge>
                  </div>
                ))}
              </div>
            </div>
          )}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isSubmitDisabled}
            >
              {requestLeaveMutation.isPending && (
                <Loader2 className="mr-1.5 size-4 animate-spin" />
              )}
              Submit Request
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
