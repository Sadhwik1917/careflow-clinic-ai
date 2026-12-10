import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { DirectInvoiceForm } from "@/components/careflow/direct-invoice-form";
import { pageMetadata } from "@/lib/navigation";

export const Route = createFileRoute("/_authenticated/clinic/billing/new")({
  head: () => pageMetadata("New invoice", "OWNER"),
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
        role="OWNER"
        onSuccess={() => {
          void navigate({ to: "/clinic/billing" });
        }}
        onCancel={() => {
          void navigate({ to: "/clinic/billing" });
        }}
      />
    </div>
  );
}
