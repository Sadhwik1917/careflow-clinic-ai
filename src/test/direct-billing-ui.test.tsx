import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { sileo } from "sileo";
import { ClinicBillingPage } from "@/components/careflow/clinic-billing-page";
import { DirectInvoiceForm } from "@/components/careflow/direct-invoice-form";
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

const mockCreateDirectInvoice = vi.fn().mockResolvedValue({
  id: "inv-test-1111",
  invoice_number: "INV-20261110-TEST",
  total_amount: 500,
  status: "ISSUED",
});

vi.mock("@/lib/clinical.functions", () => ({
  createDirectInvoiceFn: (args: unknown) => mockCreateDirectInvoice(args),
  updateInvoiceBillingFn: vi.fn(),
  recordInvoicePaymentFn: vi.fn(),
}));

// Mock appointmentPatientsQuery
vi.mock("@/lib/appointment-queries", () => ({
  appointmentPatientsQuery: () => ({
    queryKey: ["appointment-patients"],
    queryFn: async () => ({
      rows: [
        {
          id: "patient-1111",
          first_name: "Anita",
          last_name: "Sharma",
          patient_number: "P-1001",
          phone: "9876543210",
        },
      ],
      count: 1,
    }),
  }),
}));

const clinicId = "clinic-1111-2222";
const userId = "user-1111-2222";

let currentInvoices: InvoiceWithDetails[] = [];

vi.mock("@/lib/clinical-queries", () => ({
  clinicInvoicesQuery: () => ({
    queryKey: ["clinic-invoices", clinicId],
    queryFn: async () => currentInvoices,
  }),
}));

function renderWithClient(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>
  );
}

describe("CAREFLOW AI — Direct Billing UI Workflows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentInvoices = [
      {
        id: "inv-1",
        clinic_id: clinicId,
        patient_id: "patient-1111",
        appointment_id: null,
        created_by: userId,
        issued_at: "2026-11-10T10:00:00Z",
        invoice_number: "INV-20261110-0001",
        status: "ISSUED",
        subtotal: 400,
        discount: 0,
        tax: 0,
        total_amount: 400,
        amount_paid: 0,
        amount_due: 400,
        created_at: "2026-11-10T10:00:00Z",
        updated_at: "2026-11-10T10:00:00Z",
        customer_type: "PATIENT",
        patient: {
          id: "patient-1111",
          patient_number: "P-1001",
          first_name: "Anita",
          last_name: "Sharma",
          phone: "9876543210",
        },
        items: [
          {
            id: "item-1",
            invoice_id: "inv-1",
            description: "OPD Consultation",
            quantity: 1,
            unit_price: 400,
            total: 400,
            is_free: false,
            created_at: "2026-11-10T10:00:00Z",
          },
        ],
        payments: [],
      },
      {
        id: "inv-2",
        clinic_id: clinicId,
        patient_id: null,
        appointment_id: null,
        created_by: userId,
        issued_at: "2026-11-10T11:00:00Z",
        invoice_number: "INV-20261110-0002",
        status: "ISSUED",
        subtotal: 120,
        discount: 0,
        tax: 0,
        total_amount: 120,
        amount_paid: 120,
        amount_due: 0,
        created_at: "2026-11-10T11:00:00Z",
        updated_at: "2026-11-10T11:00:00Z",
        customer_type: "WALK_IN",
        customer_name: "Ramesh Walkin",
        customer_phone: "9811223344",
        patient: null,
        items: [
          {
            id: "item-2",
            invoice_id: "inv-2",
            description: "Rx: Paracetamol 650mg",
            quantity: 2,
            unit_price: 60,
            total: 120,
            is_free: false,
            created_at: "2026-11-10T11:00:00Z",
          },
        ],
        payments: [],
      },
    ];
  });

  it("Billing Dashboard displays 'Create Invoice' action linking to /clinic/billing/new", async () => {
    renderWithClient(<ClinicBillingPage clinicId={clinicId} />);

    // Check header action
    const createBtn = await screen.findByRole("link", { name: /create invoice/i });
    expect(createBtn).toBeInTheDocument();
    expect(createBtn).toHaveAttribute("href", "/clinic/billing/new");

    // Check table contains both patient and walk-in invoices
    expect(await screen.findByText("Anita Sharma")).toBeInTheDocument();
    expect(await screen.findByText("Ramesh Walkin")).toBeInTheDocument();
    expect(screen.getByText("Walk-in")).toBeInTheDocument();
  });

  it("DirectInvoiceForm renders customer type selection and supports switching to Walk-in mode", async () => {
    renderWithClient(
      <DirectInvoiceForm
        userId={userId}
        clinicId={clinicId}
        role="OWNER"
      />
    );

    // Verify Customer Type buttons
    const patientTab = screen.getByRole("button", { name: /existing patient/i });
    const walkInTab = screen.getByRole("button", { name: /walk-in \/ otc sale/i });
    expect(patientTab).toBeInTheDocument();
    expect(walkInTab).toBeInTheDocument();

    // Default is Existing Patient search input
    expect(
      screen.getByPlaceholderText(/search existing patient by name, patient id, or phone/i)
    ).toBeInTheDocument();

    // Switch to Walk-in
    fireEvent.click(walkInTab);

    // Verify Walk-in optional fields appear
    expect(screen.getByLabelText(/customer name \(optional\)/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/contact phone \(optional\)/i)).toBeInTheDocument();
  });

  it("DirectInvoiceForm supports adding, modifying items, calculating line totals and ₹0 free items", async () => {
    renderWithClient(
      <DirectInvoiceForm
        userId={userId}
        clinicId={clinicId}
        role="OWNER"
      />
    );

    // Switch to walk-in to test items independently
    fireEvent.click(screen.getByRole("button", { name: /walk-in \/ otc sale/i }));

    // Item 1 inputs
    const descInput = screen.getByPlaceholderText(/e\.g\. rx: paracetamol 650mg/i);
    fireEvent.change(descInput, { target: { value: "Rx: Free Multivitamin" } });

    // Price input
    const priceInputs = screen.getAllByPlaceholderText("0.00");
    const unitPriceInput = priceInputs[0]!;
    fireEvent.change(unitPriceInput, { target: { value: "0" } });

    // Should indicate Free (₹0)
    expect(screen.getAllByText(/free/i).length).toBeGreaterThan(0);

    // Add another item
    const addItemBtn = screen.getByRole("button", { name: /add item/i });
    fireEvent.click(addItemBtn);

    // Now two item rows exist
    const descInputsAfter = screen.getAllByPlaceholderText(/e\.g\. rx: paracetamol 650mg/i);
    expect(descInputsAfter.length).toBe(2);
  });

  it("DirectInvoiceForm submits finalize action and invokes createDirectInvoiceFn", async () => {
    const onSuccess = vi.fn();
    const sileoSuccessSpy = vi.spyOn(sileo, "success");
    renderWithClient(
      <DirectInvoiceForm
        userId={userId}
        clinicId={clinicId}
        role="OWNER"
        onSuccess={onSuccess}
      />
    );

    // Select Walk-in
    fireEvent.click(screen.getByRole("button", { name: /walk-in \/ otc sale/i }));

    // Fill customer name
    const nameInput = screen.getByLabelText(/customer name \(optional\)/i);
    fireEvent.change(nameInput, { target: { value: "Karan Johar" } });

    // Fill item
    const descInput = screen.getByPlaceholderText(/e\.g\. rx: paracetamol 650mg/i);
    fireEvent.change(descInput, { target: { value: "Pain Relief Gel" } });

    const priceInputs = screen.getAllByPlaceholderText("0.00");
    fireEvent.change(priceInputs[0]!, { target: { value: "150" } });

    // Click Finalize & Issue Invoice
    const finalizeBtn = screen.getByRole("button", { name: /finalize & issue invoice/i });
    fireEvent.click(finalizeBtn);

    await waitFor(() => {
      expect(mockCreateDirectInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clinicId,
            customerType: "WALK_IN",
            customerName: "Karan Johar",
            finalize: true,
          }),
        })
      );
      expect(sileoSuccessSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Success",
          description: expect.stringContaining("finalized and issued"),
        })
      );
      expect(onSuccess).toHaveBeenCalled();
    });

    sileoSuccessSpy.mockRestore();
  });

  it("DirectInvoiceForm dispatches error toast via Sileo when submission fails", async () => {
    const sileoErrorSpy = vi.spyOn(sileo, "error");
    mockCreateDirectInvoice.mockRejectedValueOnce(new Error("Invoice service unavailable"));

    renderWithClient(
      <DirectInvoiceForm
        userId={userId}
        clinicId={clinicId}
        role="OWNER"
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /walk-in \/ otc sale/i }));
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. rx: paracetamol 650mg/i), {
      target: { value: "Pain Relief Gel" },
    });
    const priceInputs = screen.getAllByPlaceholderText("0.00");
    fireEvent.change(priceInputs[0]!, { target: { value: "150" } });

    fireEvent.click(screen.getByRole("button", { name: /finalize & issue invoice/i }));

    await waitFor(() => {
      expect(sileoErrorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Error",
          description: "Invoice service unavailable",
        })
      );
    });

    sileoErrorSpy.mockRestore();
  });
});
