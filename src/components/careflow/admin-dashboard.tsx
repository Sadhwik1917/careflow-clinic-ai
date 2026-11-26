import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Building2,
  ClipboardCheck,
  FileText,
  ListOrdered,
  Receipt,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import { PageTitle } from "./page-title";
import { StatisticsCard } from "./statistics-card";
import { EmptyState, ErrorState, LoadingState } from "./feedback";
import { AdminClinicRows, ClinicListHeader } from "./admin-clinic-list";
import { MotionReveal } from "./motion-primitives";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { adminActivityQuery, adminClinicsQuery, adminStatsQuery } from "@/lib/admin-data";
import { navigation } from "@/lib/navigation";
import { labelFor } from "@/lib/clinic-activity";
import { useAdminAiCopilot } from "@/components/careflow/admin-ai-assistant";

export interface AdminDashboardProps {
  onOpenGovernancePrompt?: ((prompt: string) => void) | undefined;
}

export function AdminDashboard({ onOpenGovernancePrompt }: AdminDashboardProps = {}) {
  const stats = useQuery(adminStatsQuery);
  const clinics = useQuery(adminClinicsQuery);
  const activity = useQuery(adminActivityQuery);
  const copilot = useAdminAiCopilot();

  const val = (n: number | null | undefined) => (stats.isPending ? "…" : n ?? null);
  const det = (n: number | null | undefined, ok: string) =>
    stats.isPending ? "Loading" : n === null || n === undefined ? "Couldn't load" : ok;
  const items = navigation.PLATFORM_ADMIN.filter(
    (i) => i.group === "Workspace" && i.title !== "Dashboard"
  ).slice(0, 3);

  const pendingCount = typeof stats.data?.pending === "number" ? stats.data.pending : 0;

  const handleQuickPrompt = (prompt: string) => {
    if (onOpenGovernancePrompt) {
      onOpenGovernancePrompt(prompt);
    } else {
      copilot.openCopilot(prompt);
    }
  };

  const verificationPrompt =
    pendingCount > 0
      ? `We currently have ${pendingCount} pending clinic verifications. Summarize the verification approval checklist and 6-month reverification rules.`
      : "Summarize the platform clinic verification approval checklist and 6-month reverification rules.";

  const subscriptionPrompt =
    "Explain Starter, Professional, and Max AI subscription tier limits, AI credit quotas, and throttling rules.";

  const rbacPrompt =
    "Review platform RLS boundaries, RBAC security roles, confidential vector store isolation, and immutable audit logging policies.";

  const auditPrompt =
    "What are the platform system audit, forensic review, and verification procedures?";

  return (
    <>
      <PageTitle title="Platform overview" description="Platform administrator workspace" />

      <MotionReveal>
        <section aria-label="Overview statistics" className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatisticsCard
            label="Clinics"
            value={val(stats.data?.clinics)}
            detail={det(stats.data?.clinics, "All registered clinics")}
            icon={Building2}
          />
          <StatisticsCard
            label="Subscriptions"
            value={val(stats.data?.subscriptions)}
            detail={det(stats.data?.subscriptions, "Active paid plans and running trials")}
            icon={Receipt}
          />
          <StatisticsCard
            label="Users"
            value={val(stats.data?.users)}
            detail={det(stats.data?.users, "Registered accounts")}
            icon={Users}
          />
          <StatisticsCard
            label="Pending reviews"
            value={val(stats.data?.pending)}
            detail={det(stats.data?.pending, "Clinics awaiting verification")}
            icon={ClipboardCheck}
          />
        </section>
      </MotionReveal>

      {/* Governance AI Quick Actions */}
      <MotionReveal>
        <section
          aria-label="Governance AI quick actions"
          className="mt-6 rounded-xl border border-primary/20 bg-primary/5 p-4 sm:p-5 shadow-2xs"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3.5">
            <div className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground shadow-xs">
                <Sparkles className="size-4" />
              </span>
              <div>
                <h2 className="text-sm font-semibold text-foreground">Governance AI Quick Actions</h2>
                <p className="text-xs text-muted-foreground">
                  Contextual compliance and policy inquiries grounded in the confidential vector store
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 self-start sm:self-auto">
              <Badge
                variant="outline"
                className="text-[10px] font-bold uppercase tracking-wider border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10"
              >
                CONFIDENTIAL
              </Badge>
              <Badge variant="secondary" className="text-[10px] font-medium">
                Unmetered
              </Badge>
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <Button
              variant="outline"
              size="sm"
              type="button"
              onClick={() => handleQuickPrompt(verificationPrompt)}
              className="h-auto py-2.5 px-3 justify-start items-start text-left bg-card hover:bg-accent/80 border-border/80 whitespace-normal gap-2.5 cursor-pointer shadow-2xs"
            >
              <ClipboardCheck className="size-4 text-primary shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-medium text-xs text-foreground">Verify Clinic Compliance Rules</div>
                <div className="text-[11px] text-muted-foreground line-clamp-1">
                  {pendingCount > 0 ? `${pendingCount} reviews pending · Checklist & reverification` : "Checklist criteria & 6-month reverification"}
                </div>
              </div>
            </Button>

            <Button
              variant="outline"
              size="sm"
              type="button"
              onClick={() => handleQuickPrompt(subscriptionPrompt)}
              className="h-auto py-2.5 px-3 justify-start items-start text-left bg-card hover:bg-accent/80 border-border/80 whitespace-normal gap-2.5 cursor-pointer shadow-2xs"
            >
              <Receipt className="size-4 text-primary shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-medium text-xs text-foreground">Audit Subscription AI Quotas</div>
                <div className="text-[11px] text-muted-foreground line-clamp-1">
                  Starter, Pro, & Max AI quotas and throttling
                </div>
              </div>
            </Button>

            <Button
              variant="outline"
              size="sm"
              type="button"
              onClick={() => handleQuickPrompt(rbacPrompt)}
              className="h-auto py-2.5 px-3 justify-start items-start text-left bg-card hover:bg-accent/80 border-border/80 whitespace-normal gap-2.5 cursor-pointer shadow-2xs"
            >
              <ShieldAlert className="size-4 text-primary shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-medium text-xs text-foreground">Review Platform RBAC & RLS</div>
                <div className="text-[11px] text-muted-foreground line-clamp-1">
                  Tenant isolation & immutable audit logging
                </div>
              </div>
            </Button>

            <Button
              variant="outline"
              size="sm"
              type="button"
              onClick={() => handleQuickPrompt(auditPrompt)}
              className="h-auto py-2.5 px-3 justify-start items-start text-left bg-card hover:bg-accent/80 border-border/80 whitespace-normal gap-2.5 cursor-pointer shadow-2xs"
            >
              <FileText className="size-4 text-primary shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-medium text-xs text-foreground">System Audit Guidelines</div>
                <div className="text-[11px] text-muted-foreground line-clamp-1">
                  Forensic review & verification procedures
                </div>
              </div>
            </Button>
          </div>
        </section>
      </MotionReveal>

      {stats.isError && (
        <div className="mt-4">
          <ErrorState title="Statistics couldn't load" onRetry={() => stats.refetch()} />
        </div>
      )}

      <div className="mt-9 grid gap-8 xl:grid-cols-[1.8fr_1fr]">
        <section>
          <div className="mb-4 flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold">Clinics</h2>
            <Button asChild variant="ghost" size="sm" className="text-primary">
              <Link to="/admin/clinics">
                View all
                <ArrowUpRight />
              </Link>
            </Button>
          </div>
          <div className="overflow-hidden rounded-lg border bg-card">
            <ClinicListHeader />
            {clinics.isPending ? (
              <div className="px-5">
                <LoadingState label="Loading clinics…" />
              </div>
            ) : clinics.isError ? (
              <ErrorState title="Clinics couldn't load" onRetry={() => clinics.refetch()} />
            ) : (
              <AdminClinicRows rows={clinics.data.slice(0, 5)} />
            )}
          </div>
        </section>

        <section>
          <div className="mb-4 flex min-h-8 items-center">
            <h2 className="text-base font-semibold">Platform activity</h2>
          </div>
          <div className="border-t border-b">
            {activity.isPending ? (
              <LoadingState label="Loading activity…" />
            ) : activity.isError ? (
              <ErrorState title="Activity couldn't load" onRetry={() => activity.refetch()} />
            ) : activity.data.length === 0 ? (
              <EmptyState
                icon={ListOrdered}
                title="No activity recorded"
                description="Audit events will appear here as they are logged."
              />
            ) : (
              <ul className="divide-y">
                {activity.data.map((a) => (
                  <li key={a.id} className="py-3 text-sm">
                    <span className="block font-medium">{labelFor(a.action)}</span>
                    {a.clinic && (
                      <Link
                        to="/admin/clinics/$clinicId"
                        params={{ clinicId: a.clinic.id }}
                        className="block text-primary hover:underline"
                      >
                        {a.clinic.display_name} · {a.clinic.clinic_code}
                      </Link>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {new Date(a.created_at).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>

      <section className="mt-9">
        <h2 className="mb-4 text-base font-semibold">Workspace</h2>
        <div className="grid gap-4 md:grid-cols-3">
          {items.map((item) => (
            <Button
              key={item.path}
              asChild
              variant="outline"
              className="h-auto justify-start gap-4 whitespace-normal bg-card p-5 text-left shadow-none"
            >
              <Link to={item.path}>
                <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-secondary text-primary">
                  <item.icon className="size-5" strokeWidth={1.6} />
                </span>
                <span className="flex-1 font-medium">{item.title}</span>
                <ArrowUpRight className="text-muted-foreground" />
              </Link>
            </Button>
          ))}
        </div>
      </section>
    </>
  );
}
