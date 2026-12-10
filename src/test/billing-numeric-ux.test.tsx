import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ClinicBillingPage } from "@/components/careflow/clinic-billing-page";
import { Input } from "@/components/ui/input";
import type { InvoiceWithDetails } from "@/lib/clinical";

afterEach(cleanup);

// Mock Link and navigation from @tanstack/react-router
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

const mockUpdateInvoiceBilling = vi.fn().mockResolvedValue({
  id: "inv-1111-2222",
  total_amount: 1500,
  status: "ISSUED",
});

const mockRecordInvoicePayment = vi.fn().mockResolvedValue({
  payment: { amount: 500 },
  invoice: { status: "PAID" },
});

vi.mock("@/lib/clinical.functions", () => ({
  updateInvoiceBillingFn: (args: unknown) => mockUpdateInvoiceBilling(args),
  recordInvoicePaymentFn: (args: unknown) => mockRecordInvoicePayment(args),
}));

const clinicId = "clinic-1234-5678";

const sampleDraftInvoice: InvoiceWithDetails = {
  id: "inv-draft-001",
  clinic_id: clinicId,
  patient_id: "patient-1",
  appointment_id: null,
  created_by: null,
  issued_at: null,
  invoice_number: "INV-2026-0001",
  status: "DRAFT",
  subtotal: 500,
  discount: 0,
  tax: 0,
  total_amount: 500,
  amount_paid: 0,
  amount_due: 500,
  created_at: "2026-11-01T10:00:00Z",
  updated_at: "2026-11-01T10:00:00Z",
  patient: {
    id: "patient-1",
    first_name: "John",
    last_name: "Doe",
    patient_number: "P-100",
    phone: "9876543210",
  },
  items: [
    {
      id: "item-1",
      invoice_id: "inv-draft-001",
      description: "Doctor Consultation Fee",
      quantity: 1,
      unit_price: 500,
      total: 500,
      is_free: false,
      created_at: "2026-11-01T10:00:00Z",
    },
  ],
  payments: [],
};

const sampleExistingInvoiceWithValues: InvoiceWithDetails = {
  id: "inv-existing-002",
  clinic_id: clinicId,
  patient_id: "patient-2",
  appointment_id: null,
  created_by: null,
  issued_at: null,
  invoice_number: "INV-2026-0002",
  status: "ISSUED",
  subtotal: 1000,
  discount: 100,
  tax: 0,
  total_amount: 900,
  amount_paid: 0,
  amount_due: 900,
  created_at: "2026-11-02T10:00:00Z",
  updated_at: "2026-11-02T10:00:00Z",
  patient: {
    id: "patient-2",
    first_name: "Alice",
    last_name: "Smith",
    patient_number: "P-200",
    phone: "9876543211",
  },
  items: [
    {
      id: "item-ex-1",
      invoice_id: "inv-existing-002",
      description: "Specialist Consultation",
      quantity: 2,
      unit_price: 500,
      total: 950,
      is_free: false,
      created_at: "2026-11-02T10:00:00Z",
    },
  ],
  payments: [],
};

let currentInvoices: InvoiceWithDetails[] = [sampleDraftInvoice];

vi.mock("@/lib/clinical-queries", () => ({
  clinicInvoicesQuery: (cId: string) => ({
    queryKey: ["clinic-invoices", cId],
    queryFn: () => currentInvoices,
  }),
}));

function renderBillingPage() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ClinicBillingPage clinicId={clinicId} />
    </QueryClientProvider>
  );
}

describe("CAREFLOW AI — Billing Numeric Input UX Improvements", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentInvoices = [sampleDraftInvoice];
  });

  it("1 & 2. Adds an invoice item and verifies Quantity, Amount, and Product Discount are initially empty", async () => {
    renderBillingPage();

    // Click "Set Prices" or "Edit" to open dialog
    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    // Verify dialog header is open
    expect(await screen.findByText(/Invoice Pricing & Discounts/i)).toBeInTheDocument();

    // Click "+ Add Item"
    const addItemBtn = screen.getByRole("button", { name: /add item/i });
    fireEvent.click(addItemBtn);

    // Get all quantity, amount, and product discount inputs
    const quantityInputs = screen.getAllByPlaceholderText("Enter quantity");
    const amountInputs = screen.getAllByPlaceholderText("Enter amount");
    const discountInputs = screen.getAllByPlaceholderText("Enter product discount");

    // The newly added item is the second row (index 1)
    const newQtyInput = quantityInputs[1] as HTMLInputElement;
    const newAmountInput = amountInputs[1] as HTMLInputElement;
    const newDiscountInput = discountInputs[1] as HTMLInputElement;

    // Verify fields are initially empty — NOT pre-populated with 0!
    expect(newQtyInput.value).toBe("");
    expect(newAmountInput.value).toBe("");
    expect(newDiscountInput.value).toBe("");

    // Verify invoice discount is initially empty
    const invoiceDiscountInput = screen.getByPlaceholderText("Enter invoice discount") as HTMLInputElement;
    expect(invoiceDiscountInput.value).toBe("");
  });

  it("3 & 4. Enters quantity and amount directly without deleting a preloaded zero", async () => {
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    const addItemBtn = await screen.findByRole("button", { name: /add item/i });
    fireEvent.click(addItemBtn);

    const quantityInputs = screen.getAllByPlaceholderText("Enter quantity");
    const amountInputs = screen.getAllByPlaceholderText("Enter amount");

    const newQty = quantityInputs[1] as HTMLInputElement;
    const newAmt = amountInputs[1] as HTMLInputElement;

    // Directly type quantity and amount
    fireEvent.change(newQty, { target: { value: "3" } });
    fireEvent.change(newAmt, { target: { value: "250" } });

    // Values are cleanly entered without leading zero artifact (e.g. not "03" or "0250")
    expect(newQty.value).toBe("3");
    expect(newAmt.value).toBe("250");
  });

  it("5 & 6. Enters Product Discount and Invoice Discount with updated UI labels and placeholders", async () => {
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    // Verify renamed column header: "Product Disc (₹)" instead of "Line Disc (₹)"
    expect(screen.getByText("Product Disc (₹)")).toBeInTheDocument();

    const addItemBtn = await screen.findByRole("button", { name: /add item/i });
    fireEvent.click(addItemBtn);

    const quantityInputs = screen.getAllByPlaceholderText("Enter quantity");
    const amountInputs = screen.getAllByPlaceholderText("Enter amount");
    const discountInputs = screen.getAllByPlaceholderText("Enter product discount");

    fireEvent.change(quantityInputs[1]!, { target: { value: "2" } });
    fireEvent.change(amountInputs[1]!, { target: { value: "100" } });
    fireEvent.change(discountInputs[1]!, { target: { value: "20" } });

    expect((discountInputs[1] as HTMLInputElement).value).toBe("20");

    // Enter Invoice Discount
    const invDiscountInput = screen.getByPlaceholderText("Enter invoice discount") as HTMLInputElement;
    fireEvent.change(invDiscountInput, { target: { value: "50" } });
    expect(invDiscountInput.value).toBe("50");

    // Verify breakdown card displays "Product Discount" (not "Line Items Discount")
    expect(screen.getByText("Product Discount")).toBeInTheDocument();
  });

  it("7 & 8. Scrolling mouse wheel while numeric field is focused prevents value changes and preserves page scrolling", () => {
    const onWheelMock = vi.fn();
    const { container } = render(
      <Input
        type="number"
        value="100"
        onChange={() => {}}
        onWheel={onWheelMock}
        placeholder="Enter amount"
      />
    );

    const input = container.querySelector("input") as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    const blurSpy = vi.spyOn(input, "blur");

    // Dispatch a wheel event as occurs when mouse wheel is scrolled
    const wheelEvt = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
    input.dispatchEvent(wheelEvt);

    // Blurring on wheel disarms the numeric stepping without preventDefault
    expect(blurSpy).toHaveBeenCalled();
    expect(onWheelMock).toHaveBeenCalled();
    expect(wheelEvt.defaultPrevented).toBe(false); // Normal scrolling preserved!
    expect(input.value).toBe("100"); // Value was NOT changed!
  });

  it("9. Verifies spinner controls are stripped via CSS and component classes", () => {
    const { container } = render(<Input type="number" placeholder="Enter amount" />);
    const input = container.querySelector("input") as HTMLInputElement;

    // Checks appearance: textfield and webkit spin button removal utility classes
    expect(input.className).toContain("[appearance:textfield]");
    expect(input.className).toContain("[&::-webkit-outer-spin-button]:appearance-none");
    expect(input.className).toContain("[&::-webkit-inner-spin-button]:appearance-none");
  });

  it("10 & 11. Verifies invoice totals update correctly and empty fields never produce NaN", async () => {
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    const addItemBtn = await screen.findByRole("button", { name: /add item/i });
    fireEvent.click(addItemBtn);

    // Initially newly added item fields are empty:
    // Verify no "NaN" or "undefined" is visible in the entire dialog
    expect(screen.queryByText(/NaN/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/undefined/i)).not.toBeInTheDocument();

    const quantityInputs = screen.getAllByPlaceholderText("Enter quantity");
    const amountInputs = screen.getAllByPlaceholderText("Enter amount");
    const discountInputs = screen.getAllByPlaceholderText("Enter product discount");

    // Enter values
    fireEvent.change(quantityInputs[1]!, { target: { value: "4" } });
    fireEvent.change(amountInputs[1]!, { target: { value: "50" } }); // Gross 200
    fireEvent.change(discountInputs[1]!, { target: { value: "30" } }); // Product discount 30 -> line net = 170

    // Row 1 is 500, Row 2 is 170 -> Subtotal 700, Total Discounts 30, Net 670, Balance Due 670
    expect(screen.queryByText(/NaN/i)).not.toBeInTheDocument();
    expect(screen.getAllByText("₹670").length).toBeGreaterThanOrEqual(1);

    // Now clear an input back to empty
    fireEvent.change(amountInputs[1]!, { target: { value: "" } });
    expect(screen.queryByText(/NaN/i)).not.toBeInTheDocument();
  });

  it("12. Verifies existing saved invoices continue to display their actual values correctly", async () => {
    currentInvoices = [sampleExistingInvoiceWithValues];
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /edit/i });
    fireEvent.click(editBtn);

    // Existing invoice item had quantity: 2, unit_price: 500, discount: 50
    const qtyInput = screen.getByPlaceholderText("Enter quantity") as HTMLInputElement;
    const amountInput = screen.getByPlaceholderText("Enter amount") as HTMLInputElement;
    const discountInput = screen.getByPlaceholderText("Enter product discount") as HTMLInputElement;
    const invoiceDiscountInput = screen.getByPlaceholderText("Enter invoice discount") as HTMLInputElement;

    expect(qtyInput.value).toBe("2");
    expect(amountInput.value).toBe("500");
    expect(discountInput.value).toBe("50");
    // Invoice level discount was 100
    expect(invoiceDiscountInput.value).toBe("100");
  });

  it("13a. Verifies invoice draft save persists input values", async () => {
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    const saveDraftBtn = screen.getByRole("button", { name: /save draft/i });
    fireEvent.click(saveDraftBtn);

    await waitFor(() => {
      expect(mockUpdateInvoiceBilling).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            finalize: false,
            clinicId,
            invoiceId: "inv-draft-001",
          }),
        })
      );
    });
  });

  it("13b. Verifies invoice finalization validates and executes correctly", async () => {
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    const finalizeBtn = screen.getByRole("button", { name: /finalize & issue bill/i });
    expect(finalizeBtn).toBeEnabled();
    fireEvent.click(finalizeBtn);

    await waitFor(() => {
      expect(mockUpdateInvoiceBilling).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            finalize: true,
            clinicId,
            invoiceId: "inv-draft-001",
          }),
        })
      );
    });
  });

  it("14. Supports genuinely free medicines: entering 0 clears missing warning, renders Free badge, and finalizes with ₹0", async () => {
    // Draft invoice containing an unpriced medicine
    const draftWithMed: InvoiceWithDetails = {
      ...sampleDraftInvoice,
      id: "inv-draft-med-001",
      items: [
        {
          id: "item-consult",
          invoice_id: "inv-draft-med-001",
          description: "Doctor Consultation Fee",
          quantity: 1,
          unit_price: 500,
          total: 500,
          is_free: false,
          created_at: "2026-11-01T10:00:00Z",
        },
        {
          id: "item-unpriced-med",
          invoice_id: "inv-draft-med-001",
          description: "Rx: Paracetamol 650mg",
          quantity: 10,
          unit_price: 0,
          total: 0,
          is_free: false,
          created_at: "2026-11-01T10:00:00Z",
        },
      ],
    };

    currentInvoices = [draftWithMed];
    renderBillingPage();

    const editBtn = await screen.findByRole("button", { name: /set prices|edit/i });
    fireEvent.click(editBtn);

    // Initial state: unpriced medicine triggers "Missing Medicine Pricing" alert
    expect(screen.getByText("Missing Medicine Pricing")).toBeInTheDocument();
    const finalizeBtn = screen.getByRole("button", { name: /finalize & issue bill/i });
    expect(finalizeBtn).toBeDisabled();

    // Medicine unit price input is initially empty string
    const amountInputs = screen.getAllByPlaceholderText("Enter amount");
    expect(amountInputs.length).toBe(2);
    expect((amountInputs[1] as HTMLInputElement).value).toBe("");

    // Enter "0" explicitly for the medicine unit price
    fireEvent.change(amountInputs[1]!, { target: { value: "0" } });

    // "Missing Medicine Pricing" alert is removed!
    expect(screen.queryByText("Missing Medicine Pricing")).not.toBeInTheDocument();

    // "Free" badge is displayed!
    expect(screen.getByText("Free")).toBeInTheDocument();

    // Finalize button is now enabled!
    expect(finalizeBtn).toBeEnabled();

    // Click Finalize
    fireEvent.click(finalizeBtn);

    await waitFor(() => {
      expect(mockUpdateInvoiceBilling).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            finalize: true,
            clinicId,
            invoiceId: "inv-draft-med-001",
            items: expect.arrayContaining([
              expect.objectContaining({
                description: "Doctor Consultation Fee",
                unit_price: 500,
                quantity: 1,
              }),
              expect.objectContaining({
                description: "Rx: Paracetamol 650mg",
                unit_price: 0,
                quantity: 10,
                is_free: true,
              }),
            ]),
          }),
        })
      );
    });
  });

  it("15. Invoice list displays 'Free' badge (not 'No Price') and no 'Price needed' warning for persisted free medicines", async () => {
    // Invoice 1: Contains an explicitly free medicine (already saved/retrieved with is_free: true)
    const invoiceWithFreeMed: InvoiceWithDetails = {
      ...sampleDraftInvoice,
      id: "inv-persisted-free-001",
      status: "DRAFT",
      items: [
        {
          id: "item-1",
          invoice_id: "inv-persisted-free-001",
          description: "Doctor Consultation Fee",
          quantity: 1,
          unit_price: 500,
          total: 500,
          is_free: false,
          created_at: "2026-11-01T10:00:00Z",
        },
        {
          id: "item-2",
          invoice_id: "inv-persisted-free-001",
          description: "Rx: Government Polio Drops",
          quantity: 1,
          unit_price: 0,
          total: 0,
          is_free: true,
          created_at: "2026-11-01T10:00:00Z",
        },
      ],
    };

    // Invoice 2: Contains an unpriced draft medicine (not explicitly free)
    const invoiceWithUnpricedMed: InvoiceWithDetails = {
      ...sampleDraftInvoice,
      id: "inv-unpriced-002",
      status: "DRAFT",
      items: [
        {
          id: "item-3",
          invoice_id: "inv-unpriced-002",
          description: "Rx: Unpriced Antibiotic",
          quantity: 1,
          unit_price: 0,
          total: 0,
          is_free: false,
          created_at: "2026-11-01T10:00:00Z",
        },
      ],
    };

    currentInvoices = [invoiceWithFreeMed, invoiceWithUnpricedMed];
    renderBillingPage();

    // Invoice 1 should display 'Free' for the free medicine, not 'No Price'
    expect(await screen.findByText(/Rx: Government Polio Drops \(Free\)/i)).toBeInTheDocument();

    // Invoice 2 should display 'No Price' for the unpriced medicine
    expect(screen.getByText(/Rx: Unpriced Antibiotic \(No Price\)/i)).toBeInTheDocument();

    // Only ONE 'Price needed' badge should exist across the list (for invoice 2, NOT invoice 1)
    const priceNeededWarnings = screen.getAllByText(/Price needed/i);
    expect(priceNeededWarnings.length).toBe(1);
  });
});
