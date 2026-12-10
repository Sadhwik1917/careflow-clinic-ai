import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ClinicBillingPage } from "@/components/careflow/clinic-billing-page";
import type { InvoiceWithDetails } from "@/lib/clinical";

afterEach(cleanup);

// Mock @tanstack/react-router
vi.mock("@tanstack/react-router", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
    useNavigate: () => vi.fn(),
  };
});

const clinicId = "clinic-billing-test-id";
const mockUpdateInvoiceBillingFn = vi.fn();
const mockRecordInvoicePaymentFn = vi.fn();
const mockCreateDirectInvoiceFn = vi.fn();

vi.mock("@/lib/clinical.functions", () => ({
  updateInvoiceBillingFn: (args: unknown) => mockUpdateInvoiceBillingFn(args),
  recordInvoicePaymentFn: (args: unknown) => mockRecordInvoicePaymentFn(args),
  createDirectInvoiceFn: (args: unknown) => mockCreateDirectInvoiceFn(args),
}));

let currentInvoices: InvoiceWithDetails[] = [];

vi.mock("@/lib/clinical-queries", () => ({
  clinicInvoicesQuery: (_clinicId: string, status?: string) => ({
    queryKey: ["clinic-invoices", clinicId, status],
    queryFn: async () => {
      if (!status || status === "ALL") return currentInvoices;
      return currentInvoices.filter((i) => i.status === status);
    },
  }),
}));

function renderBillingPage(props: { role?: "OWNER" | "STAFF"; newInvoiceHref?: string } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <ClinicBillingPage clinicId={clinicId} {...props} />
    </QueryClientProvider>
  );
}

// Fixtures
const appointmentDraftInvoice: InvoiceWithDetails = {
  id: "inv-appt-draft-001",
  clinic_id: clinicId,
  patient_id: "patient-101",
  appointment_id: "appt-501",
  created_by: "user-doctor-1",
  issued_at: null,
  invoice_number: "INV-2026-001",
  status: "DRAFT",
  subtotal: 500,
  discount: 0,
  tax: 0,
  total_amount: 500,
  amount_paid: 0,
  amount_due: 500,
  created_at: "2026-11-10T10:00:00Z",
  updated_at: "2026-11-10T10:00:00Z",
  customer_type: "PATIENT",
  patient: {
    id: "patient-101",
    patient_number: "P-1001",
    first_name: "Rahul",
    last_name: "Verma",
    phone: "9876543210",
  },
  items: [
    {
      id: "item-101",
      invoice_id: "inv-appt-draft-001",
      description: "Doctor Consultation Fee",
      quantity: 1,
      unit_price: 500,
      total: 500,
      is_free: false,
      created_at: "2026-11-10T10:00:00Z",
    },
  ],
  payments: [],
};

const directBillingPatientDraftInvoice: InvoiceWithDetails = {
  id: "inv-direct-draft-002",
  clinic_id: clinicId,
  patient_id: "patient-102",
  appointment_id: null,
  created_by: "user-staff-1",
  issued_at: null,
  invoice_number: "INV-2026-002",
  status: "DRAFT",
  subtotal: 350,
  discount: 0,
  tax: 0,
  total_amount: 350,
  amount_paid: 0,
  amount_due: 350,
  created_at: "2026-11-10T11:00:00Z",
  updated_at: "2026-11-10T11:00:00Z",
  customer_type: "PATIENT",
  patient: {
    id: "patient-102",
    patient_number: "P-1002",
    first_name: "Sunita",
    last_name: "Mehra",
    phone: "9811223344",
  },
  items: [
    {
      id: "item-201",
      invoice_id: "inv-direct-draft-002",
      description: "Dermatology Procedure",
      quantity: 1,
      unit_price: 350,
      total: 350,
      is_free: false,
      created_at: "2026-11-10T11:00:00Z",
    },
  ],
  payments: [],
};

const walkInDraftInvoice: InvoiceWithDetails = {
  id: "inv-walkin-draft-003",
  clinic_id: clinicId,
  patient_id: null,
  appointment_id: null,
  created_by: "user-staff-1",
  issued_at: null,
  invoice_number: "INV-2026-003",
  status: "DRAFT",
  subtotal: 200,
  discount: 0,
  tax: 0,
  total_amount: 200,
  amount_paid: 0,
  amount_due: 200,
  created_at: "2026-11-10T12:00:00Z",
  updated_at: "2026-11-10T12:00:00Z",
  customer_type: "WALK_IN",
  customer_name: "Walk-in Ramesh",
  customer_phone: "9822334455",
  patient: null,
  items: [
    {
      id: "item-301",
      invoice_id: "inv-walkin-draft-003",
      description: "First Aid & Bandage Kit",
      quantity: 1,
      unit_price: 200,
      total: 200,
      is_free: false,
      created_at: "2026-11-10T12:00:00Z",
    },
  ],
  payments: [],
};

const issuedInvoiceWithBalance: InvoiceWithDetails = {
  id: "inv-issued-004",
  clinic_id: clinicId,
  patient_id: "patient-103",
  appointment_id: "appt-502",
  created_by: "user-doctor-1",
  issued_at: "2026-11-10T13:00:00Z",
  invoice_number: "INV-2026-004",
  status: "ISSUED",
  subtotal: 800,
  discount: 50,
  tax: 0,
  total_amount: 750,
  amount_paid: 0,
  amount_due: 750,
  created_at: "2026-11-10T13:00:00Z",
  updated_at: "2026-11-10T13:00:00Z",
  customer_type: "PATIENT",
  patient: {
    id: "patient-103",
    patient_number: "P-1003",
    first_name: "Amit",
    last_name: "Kapoor",
    phone: "9833445566",
  },
  items: [
    {
      id: "item-401",
      invoice_id: "inv-issued-004",
      description: "General Consultation",
      quantity: 1,
      unit_price: 800,
      total: 750,
      is_free: false,
      created_at: "2026-11-10T13:00:00Z",
    },
  ],
  payments: [],
};

const partiallyPaidInvoiceWithBalance: InvoiceWithDetails = {
  id: "inv-partial-005",
  clinic_id: clinicId,
  patient_id: "patient-104",
  appointment_id: null,
  created_by: "user-staff-1",
  issued_at: "2026-11-10T14:00:00Z",
  invoice_number: "INV-2026-005",
  status: "PARTIALLY_PAID",
  subtotal: 1000,
  discount: 0,
  tax: 0,
  total_amount: 1000,
  amount_paid: 400,
  amount_due: 600,
  created_at: "2026-11-10T14:00:00Z",
  updated_at: "2026-11-10T14:30:00Z",
  customer_type: "PATIENT",
  patient: {
    id: "patient-104",
    patient_number: "P-1004",
    first_name: "Pooja",
    last_name: "Sharma",
    phone: "9844556677",
  },
  items: [
    {
      id: "item-501",
      invoice_id: "inv-partial-005",
      description: "Minor Surgery & Dressing",
      quantity: 1,
      unit_price: 1000,
      total: 1000,
      is_free: false,
      created_at: "2026-11-10T14:00:00Z",
    },
  ],
  payments: [
    {
      id: "pay-501",
      invoice_id: "inv-partial-005",
      clinic_id: clinicId,
      amount: 400,
      payment_method: "UPI",
      status: "SUCCESS",
      transaction_reference: "UPI-492019482",
      paid_at: "2026-11-10T14:30:00Z",
      patient_id: "patient-104",
      recorded_by: "user-staff-1",
      created_at: "2026-11-10T14:30:00Z",
    },
  ],
};

const paidInvoice: InvoiceWithDetails = {
  id: "inv-paid-006",
  clinic_id: clinicId,
  patient_id: "patient-105",
  appointment_id: "appt-503",
  created_by: "user-doctor-1",
  issued_at: "2026-11-10T15:00:00Z",
  invoice_number: "INV-2026-006",
  status: "PAID",
  subtotal: 600,
  discount: 0,
  tax: 0,
  total_amount: 600,
  amount_paid: 600,
  amount_due: 0,
  created_at: "2026-11-10T15:00:00Z",
  updated_at: "2026-11-10T15:15:00Z",
  customer_type: "PATIENT",
  patient: {
    id: "patient-105",
    patient_number: "P-1005",
    first_name: "Deepak",
    last_name: "Chopra",
    phone: "9855667788",
  },
  items: [
    {
      id: "item-601",
      invoice_id: "inv-paid-006",
      description: "Follow-up Consultation",
      quantity: 1,
      unit_price: 600,
      total: 600,
      is_free: false,
      created_at: "2026-11-10T15:00:00Z",
    },
  ],
  payments: [
    {
      id: "pay-601",
      invoice_id: "inv-paid-006",
      clinic_id: clinicId,
      amount: 600,
      payment_method: "CASH",
      status: "SUCCESS",
      transaction_reference: null,
      paid_at: "2026-11-10T15:15:00Z",
      patient_id: "patient-105",
      recorded_by: "user-staff-1",
      created_at: "2026-11-10T15:15:00Z",
    },
  ],
};

const draftWithUnpricedMedicine: InvoiceWithDetails = {
  id: "inv-unpriced-007",
  clinic_id: clinicId,
  patient_id: "patient-106",
  appointment_id: "appt-504",
  created_by: "user-doctor-1",
  issued_at: null,
  invoice_number: "INV-2026-007",
  status: "DRAFT",
  subtotal: 0,
  discount: 0,
  tax: 0,
  total_amount: 0,
  amount_paid: 0,
  amount_due: 0,
  created_at: "2026-11-10T16:00:00Z",
  updated_at: "2026-11-10T16:00:00Z",
  customer_type: "PATIENT",
  patient: {
    id: "patient-106",
    patient_number: "P-1006",
    first_name: "Kavita",
    last_name: "Gupta",
    phone: "9866778899",
  },
  items: [
    {
      id: "item-701",
      invoice_id: "inv-unpriced-007",
      description: "Rx: Paracetamol 500mg Tablets",
      quantity: 10,
      unit_price: 0,
      total: 0,
      is_free: false,
      created_at: "2026-11-10T16:00:00Z",
    },
  ],
  payments: [],
};

describe("CAREFLOW AI — Billing UI Refinement & Invoice Actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 1. Draft invoice displays Edit and Finalize
  it("1. Draft invoice displays Edit and Finalize actions (and neither Details nor Pay in row actions)", async () => {
    currentInvoices = [appointmentDraftInvoice];
    const { container } = renderBillingPage();

    // Verify invoice row displays Edit and Finalize buttons
    const editBtn = await screen.findByRole("button", { name: /^edit$/i });
    const finalizeBtn = await screen.findByRole("button", { name: /^finalize$/i });

    expect(editBtn).toBeInTheDocument();
    expect(finalizeBtn).toBeInTheDocument();

    // Verify action container has vertical flex stack with consistent full-width buttons
    const actionContainer = container.querySelector("td:last-child div");
    expect(actionContainer?.className).toContain("flex-col");
    expect(actionContainer?.className).toContain("gap-2");
    expect(editBtn.className).toContain("w-full");
    expect(finalizeBtn.className).toContain("w-full");

    // Verify Pay action is absent for draft invoice
    expect(screen.queryByRole("button", { name: /^pay$/i })).not.toBeInTheDocument();

    // Verify Details action is absent from the row actions for draft
    expect(screen.queryByRole("button", { name: /^details$/i })).not.toBeInTheDocument();
  });

  // 2. Finalize action works for appointment-based invoices
  it("2. Finalize action works for appointment-based invoices with confirmation dialog", async () => {
    currentInvoices = [appointmentDraftInvoice];
    mockUpdateInvoiceBillingFn.mockResolvedValueOnce({
      ...appointmentDraftInvoice,
      status: "ISSUED",
      issued_at: "2026-11-10T10:05:00Z",
    });

    renderBillingPage();

    // Click Finalize button on the row
    const finalizeBtn = await screen.findByRole("button", { name: /^finalize$/i });
    fireEvent.click(finalizeBtn);

    // Confirmation dialog opens
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Finalize Invoice/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Review charges before finalizing/i)).toBeInTheDocument();
    expect(within(dialog).getByText("Rahul Verma")).toBeInTheDocument();
    expect(within(dialog).getByText("Doctor Consultation Fee")).toBeInTheDocument();

    // Confirm button in dialog
    const confirmBtn = within(dialog).getByRole("button", { name: /confirm & finalize/i });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockUpdateInvoiceBillingFn).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clinicId,
            invoiceId: "inv-appt-draft-001",
            finalize: true,
            items: expect.arrayContaining([
              expect.objectContaining({
                description: "Doctor Consultation Fee",
                quantity: 1,
                unit_price: 500,
              }),
            ]),
          }),
        })
      );
    });
  });

  // 3. Finalize action works for Direct Billing invoices (including walk-in)
  it("3a. Finalize action works for Direct Billing patient invoices", async () => {
    currentInvoices = [directBillingPatientDraftInvoice];
    mockUpdateInvoiceBillingFn.mockResolvedValueOnce({
      ...directBillingPatientDraftInvoice,
      status: "ISSUED",
      issued_at: "2026-11-10T11:05:00Z",
    });

    renderBillingPage();

    const finalizeBtn = await screen.findByRole("button", { name: /^finalize$/i });
    fireEvent.click(finalizeBtn);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Finalize Invoice/i)).toBeInTheDocument();
    expect(within(dialog).getByText("Sunita Mehra")).toBeInTheDocument();
    expect(within(dialog).getByText("Dermatology Procedure")).toBeInTheDocument();

    const confirmBtn = within(dialog).getByRole("button", { name: /confirm & finalize/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockUpdateInvoiceBillingFn).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clinicId,
            invoiceId: "inv-direct-draft-002",
            finalize: true,
          }),
        })
      );
    });
  });

  it("3b. Finalize action works for Direct Billing walk-in invoices", async () => {
    currentInvoices = [walkInDraftInvoice];
    mockUpdateInvoiceBillingFn.mockResolvedValueOnce({
      ...walkInDraftInvoice,
      status: "ISSUED",
      issued_at: "2026-11-10T12:05:00Z",
    });

    renderBillingPage();

    const finalizeBtn = await screen.findByRole("button", { name: /^finalize$/i });
    fireEvent.click(finalizeBtn);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Finalize Invoice/i)).toBeInTheDocument();
    expect(within(dialog).getByText("Walk-in Ramesh")).toBeInTheDocument();
    expect(within(dialog).getByText("First Aid & Bandage Kit")).toBeInTheDocument();

    const confirmBtn = within(dialog).getByRole("button", { name: /confirm & finalize/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockUpdateInvoiceBillingFn).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clinicId,
            invoiceId: "inv-walkin-draft-003",
            finalize: true,
          }),
        })
      );
    });
  });

  // 4. Pay action appears for issued invoices with outstanding balances
  it("4. Pay action appears for issued invoices with outstanding balances alongside Details and Edit", async () => {
    currentInvoices = [issuedInvoiceWithBalance];
    mockRecordInvoicePaymentFn.mockResolvedValueOnce({
      payment: { amount: 750 },
      invoice: { status: "PAID" },
    });

    renderBillingPage();

    // Verify Details, Edit, and Pay are all visible for ISSUED with balance
    const detailsBtn = await screen.findByRole("button", { name: /^details$/i });
    const editBtn = await screen.findByRole("button", { name: /^edit$/i });
    const payBtn = await screen.findByRole("button", { name: /^pay$/i });

    expect(detailsBtn).toBeInTheDocument();
    expect(editBtn).toBeInTheDocument();
    expect(payBtn).toBeInTheDocument();

    // Finalize is not shown on issued invoices
    expect(screen.queryByRole("button", { name: /^finalize$/i })).not.toBeInTheDocument();

    // Clicking Pay opens the payment recording dialog
    fireEvent.click(payBtn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Record Patient Payment/i)).toBeInTheDocument();
    expect(within(dialog).getByText("Amit Kapoor")).toBeInTheDocument();

    // Confirm Payment
    const confirmPayBtn = within(dialog).getByRole("button", { name: /confirm payment/i });
    fireEvent.click(confirmPayBtn);

    await waitFor(() => {
      expect(mockRecordInvoicePaymentFn).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clinicId,
            invoiceId: "inv-issued-004",
            amount: 750,
          }),
        })
      );
    });
  });

  // 5. Pay action appears for partially paid invoices
  it("5. Pay action appears for partially paid invoices alongside Details (Edit and Finalize absent)", async () => {
    currentInvoices = [partiallyPaidInvoiceWithBalance];
    renderBillingPage();

    // Verify Details and Pay are visible
    const detailsBtn = await screen.findByRole("button", { name: /^details$/i });
    const payBtn = await screen.findByRole("button", { name: /^pay$/i });

    expect(detailsBtn).toBeInTheDocument();
    expect(payBtn).toBeInTheDocument();

    // Edit and Finalize are absent for partially paid invoices
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^finalize$/i })).not.toBeInTheDocument();

    // Clicking Pay opens payment dialog with remaining amount_due
    fireEvent.click(payBtn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Record Patient Payment/i)).toBeInTheDocument();
    const amountInput = within(dialog).getByLabelText(/amount to collect/i) as HTMLInputElement;
    expect(amountInput.value).toBe("600");
  });

  // 6. Pay action is absent for paid invoices
  it("6. Pay action is absent for paid invoices (only Details is visible)", async () => {
    currentInvoices = [paidInvoice];
    renderBillingPage();

    // Verify Details is visible
    const detailsBtn = await screen.findByRole("button", { name: /^details$/i });
    expect(detailsBtn).toBeInTheDocument();

    // Pay, Edit, Finalize are all absent
    expect(screen.queryByRole("button", { name: /^pay$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^finalize$/i })).not.toBeInTheDocument();
  });

  // 7. Actions remain accessible without clipping
  it("7. Actions remain accessible with responsive horizontal scroll and explicit column widths", async () => {
    currentInvoices = [issuedInvoiceWithBalance];
    const { container } = renderBillingPage();

    // Wait for invoices to load
    await screen.findByRole("button", { name: /^details$/i });

    // Table container has overflow-x-auto for controlled scrolling
    const scrollContainer = container.querySelector(".overflow-x-auto");
    expect(scrollContainer).toBeInTheDocument();

    // Table element has minimum width so columns are never squished
    const table = container.querySelector("table");
    expect(table?.className).toContain("min-w-[1060px]");

    // Actions header has dedicated min-width preventing button clipping
    const ths = container.querySelectorAll("th");
    const actionsTh = Array.from(ths).find((th) => th.textContent?.includes("Actions"));
    expect(actionsTh?.className).toContain("min-w-[140px]");

    // Action buttons are arranged in a vertical flex stack
    const actionContainer = container.querySelector("td:last-child div");
    expect(actionContainer?.className).toContain("flex-col");
    expect(actionContainer?.className).toContain("gap-2");

    // Action buttons are fully present in DOM with consistent full width
    const detailsBtn = screen.getByRole("button", { name: /^details$/i });
    const editBtn = screen.getByRole("button", { name: /^edit$/i });
    const payBtn = screen.getByRole("button", { name: /^pay$/i });

    expect(detailsBtn).toBeInTheDocument();
    expect(editBtn).toBeInTheDocument();
    expect(payBtn).toBeInTheDocument();

    expect(detailsBtn.className).toContain("w-full");
    expect(editBtn.className).toContain("w-full");
    expect(payBtn.className).toContain("w-full");
  });

  // 8. Both Owner and Staff views respect permissions
  it("8a. Owner billing view renders and executes all authorized invoice actions", async () => {
    currentInvoices = [appointmentDraftInvoice];
    renderBillingPage({ role: "OWNER" });

    // Draft actions are available in Owner view
    expect(await screen.findByRole("button", { name: /^edit$/i })).toBeEnabled();
    expect(await screen.findByRole("button", { name: /^finalize$/i })).toBeEnabled();
  });

  it("8b. Staff billing view renders and executes all authorized invoice actions", async () => {
    currentInvoices = [issuedInvoiceWithBalance];
    renderBillingPage({ role: "STAFF", newInvoiceHref: "/staff/billing/new" });

    // Issued actions are available in Staff view
    expect(await screen.findByRole("button", { name: /^details$/i })).toBeEnabled();
    expect(await screen.findByRole("button", { name: /^edit$/i })).toBeEnabled();
    expect(await screen.findByRole("button", { name: /^pay$/i })).toBeEnabled();
  });

  // 9. Unpriced medicine validation and dialog warning
  it("9. Displays Missing Medicine Pricing warning in confirmation dialog for unpriced medicines", async () => {
    currentInvoices = [draftWithUnpricedMedicine];
    renderBillingPage();

    const finalizeBtn = await screen.findByRole("button", { name: /^finalize$/i });
    fireEvent.click(finalizeBtn);

    // Warning is visible in confirmation dialog
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Missing Medicine Pricing")).toBeInTheDocument();
    expect(within(dialog).getAllByText(/Rx: Paracetamol 500mg Tablets/i).length).toBeGreaterThanOrEqual(1);

    // Edit Pricing button inside confirmation dialog transitions to editor
    const editPricingBtn = within(dialog).getByRole("button", { name: /edit pricing/i });
    expect(editPricingBtn).toBeInTheDocument();
    fireEvent.click(editPricingBtn);

    // Pricing Editor dialog is opened
    expect(await screen.findByText(/Invoice Pricing & Discounts/i)).toBeInTheDocument();
  });
});
