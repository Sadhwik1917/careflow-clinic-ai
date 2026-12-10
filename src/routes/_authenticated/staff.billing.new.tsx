import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { DirectInvoiceForm } from "@/components/careflow/direct-invoice-form";
import { pageMetadata } from "@/lib/navigation";

export const Route = createFileRoute("/_authenticated/staff/billing/new")({
  head: () => pageMetadata("New invoice", "STAFF"),
  component: Page,
});

function Page() {
  const { user, membership } = Route.useRouteContext();
  const navigate = useNavigate();

  return (
    <div className="max-w-4xl mx-auto py-2">
      <DirectInvoiceForm
        userId={user.id}
        clinicId={membership?.clinic_id ?? ""}
        role="STAFF"
        onSuccess={() => {
          void navigate({ to: "/staff/billing" });
        }}
        onCancel={() => {
          void navigate({ to: "/staff/billing" });
        }}
      />
    </div>
  );
}
