import { describe, it, expect } from "vitest";
import {
  createDirectInvoice,
  listClinicInvoices,
  listPatientInvoices,
  recordInvoicePayment,
} from "@/lib/clinical.server";
import {
  calculateLineItem,
  calculateInvoiceTotals,
  formatINR,
  roundCurrency,
} from "@/lib/billing-calculations";

// Sample IDs
const clinicId = "11111111-1111-1111-1111-111111111111";
const otherClinicId = "99999999-9999-9999-9999-999999999999";
const ownerUserId = "22222222-2222-2222-2222-222222222222";
const staffUserId = "33333333-3333-3333-3333-333333333333";
const doctorUserId = "44444444-4444-4444-4444-444444444444";
const patientUserId = "55555555-5555-5555-5555-555555555555";
const patientId = "66666666-6666-6666-6666-666666666666";

/**
 * Creates a robust stateful mock DB simulating Supabase RLS and PostgREST.
 */
type MockRow = {
  id?: string;
  clinic_id?: string;
  patient_id?: string | null;
  invoice_id?: string;
  description?: string;
  status?: string;
  customer_type?: string;
  customer_name?: string | null;
  customer_phone?: string | null;
  subtotal?: number;
  discount?: number;
  tax?: number;
  total_amount?: number;
  amount_paid?: number;
  amount_due?: number;
  is_free?: boolean;
  unit_price?: number;
  quantity?: number;
  line_total?: number;
  payment_method?: string;
  amount?: number;
  reference?: string | null;
  action?: string;
  entity_type?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};
function createMockDirectBillingDb(options: {
  role?: "OWNER" | "STAFF" | "DOCTOR" | "PATIENT";
  callerClinicId?: string;
  initialInvoices?: MockRow[];
  initialPatients?: MockRow[];
  initialItems?: MockRow[];
  initialPayments?: MockRow[];
} = {}) {
  const role = options.role ?? "STAFF";
  const userClinic = options.callerClinicId ?? clinicId;

  const invoices: MockRow[] = options.initialInvoices ? [...options.initialInvoices] : [];
  const invoiceItems: MockRow[] = options.initialItems ? [...options.initialItems] : [];
  const payments: MockRow[] = options.initialPayments ? [...options.initialPayments] : [];
  const auditLogs: MockRow[] = [];

  const patients = options.initialPatients ?? [
    {
      id: patientId,
      user_id: patientUserId,
      clinic_id: clinicId,
      patient_number: "P-1001",
      first_name: "Anita",
      last_name: "Sharma",
      phone: "9876543210",
      created_at: "2026-10-01T10:00:00Z",
    },
  ];

  const db: Record<string, unknown> = {
    rpc: async (fn: string, args: { p_clinic_id?: string; p_invoice_id?: string; p_amount?: number; p_payment_method?: string; p_reference?: string; [key: string]: unknown }) => {
      if (fn === "clinic_is_operational") {
        return { data: true, error: null };
      }
      if (fn === "record_invoice_payment") {
        const inv = invoices.find((i) => i.id === args.p_invoice_id && i.clinic_id === args.p_clinic_id);
        if (!inv) throw new Error("Invoice not found.");
        if (inv.status === "PAID") throw new Error("Invoice has already been finalized or cancelled.");
        if ((args.p_amount ?? 0) > (inv.amount_due ?? 0)) {
          throw new Error(`Payment cannot exceed the outstanding balance of ₹${inv.amount_due}.`);
        }

        const newPaid = (inv.amount_paid ?? 0) + (args.p_amount ?? 0);
        const newDue = Math.max(0, (inv.total_amount ?? 0) - newPaid);
        const newStatus = newDue === 0 ? "PAID" : "PARTIALLY_PAID";

        inv.amount_paid = newPaid;
        inv.amount_due = newDue;
        inv.status = newStatus;

        const newPayment = {
          id: `pay-${Date.now()}`,
          clinic_id: args.p_clinic_id ?? clinicId,
          invoice_id: inv.id ?? "",
          patient_id: inv.patient_id ?? null, // can be null for walk-in
          amount: args.p_amount ?? 0,
          payment_method: args.p_payment_method ?? "",
          status: "SUCCESS",
          transaction_reference: args.p_reference || null,
          created_at: new Date().toISOString(),
        };
        payments.push(newPayment);

        return {
          data: { invoice: inv, payment: newPayment },
          error: null,
        };
      }
      return { data: null, error: null };
    },

    from: (table: string) => {
      let pendingInsert: MockRow | MockRow[] | null = null;
      let pendingUpdate: MockRow | null = null;
      const filters: { eq: Record<string, unknown>; in: Record<string, unknown[]> } = {
        eq: {},
        in: {},
      };

      const chain: Record<string, unknown> = {
        select: (_cols?: string, _opts?: Record<string, unknown>) => chain,
        order: () => chain,
        range: () => chain,
        limit: () => chain,

        eq: (col: string, val: unknown) => {
          filters.eq[col] = val;
          return chain;
        },

        in: (col: string, arr: unknown[]) => {
          filters.in[col] = arr;
          return chain;
        },

        insert: (data: MockRow | MockRow[]) => {
          pendingInsert = data;
          if (table === "invoices") {
            const singleData = Array.isArray(data) ? data[0] : data;
            if (singleData) {
              const row = {
                id: singleData.id || crypto.randomUUID(),
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                ...singleData,
              };
              invoices.push(row);
              pendingInsert = row;
            }
          } else if (table === "invoice_items") {
            const arr = Array.isArray(data) ? data : [data];
            for (const item of arr) {
              const itemRow = {
                id: item.id || crypto.randomUUID(),
                created_at: new Date().toISOString(),
                ...item,
              };
              invoiceItems.push(itemRow);
            }
          } else if (table === "audit_logs") {
            if (Array.isArray(data)) {
              auditLogs.push(...data);
            } else {
              auditLogs.push(data);
            }
          }
          return chain;
        },

        update: (data: MockRow) => {
          pendingUpdate = data;
          return chain;
        },

        single: async () => {
          if (table === "patients") {
            const p = patients.find(
              (row) => row.id === filters.eq["id"] && row.clinic_id === filters.eq["clinic_id"]
            );
            if (!p) return { data: null, error: { message: "Patient not found." } };
            return { data: p, error: null };
          }
          if (table === "invoices") {
            return { data: pendingInsert || invoices[invoices.length - 1], error: null };
          }
          return { data: pendingInsert, error: null };
        },

        maybeSingle: async () => {
          if (table === "profiles") {
            return { data: { platform_role: "USER", status: "ACTIVE" }, error: null };
          }
          if (table === "clinic_members") {
            if (filters.eq["clinic_id"] !== userClinic) {
              return { data: null, error: null };
            }
            return { data: { role, status: "ACTIVE" }, error: null };
          }
          if (table === "invoices") {
            const inv = invoices.find((i) => i.id === filters.eq["id"] && i.clinic_id === filters.eq["clinic_id"]);
            return { data: inv || null, error: null };
          }
          return { data: null, error: null };
        },

        then: (resolve: (val: unknown) => unknown) => {
          if (table === "invoices") {
            let res = [...invoices];
            if (filters.eq["clinic_id"]) {
              res = res.filter((i) => i.clinic_id === filters.eq["clinic_id"]);
            }
            const patientIds = filters.in["patient_id"];
            if (patientIds) {
              res = res.filter((i) => patientIds.includes(i.patient_id));
            }
            if (filters.eq["status"]) {
              res = res.filter((i) => i.status === filters.eq["status"]);
            }

            const mapped = res.map((inv) => {
              const patient = patients.find((p) => p.id === inv.patient_id) || null;
              return {
                ...inv,
                patient,
                appointment: null,
              };
            });
            return Promise.resolve({ data: mapped, error: null }).then(resolve);
          }

          if (table === "invoice_items") {
            let res = [...invoiceItems];
            const invoiceIds = filters.in["invoice_id"];
            if (invoiceIds) {
              res = res.filter((it) => invoiceIds.includes(it.invoice_id));
            }
            if (filters.eq["invoice_id"]) {
              res = res.filter((it) => it.invoice_id === filters.eq["invoice_id"]);
            }
            return Promise.resolve({ data: res, error: null }).then(resolve);
          }

          if (table === "payments") {
            let res = [...payments];
            const payInvoiceIds = filters.in["invoice_id"];
            if (payInvoiceIds) {
              res = res.filter((p) => payInvoiceIds.includes(p.invoice_id));
            }
            const payPatientIds = filters.in["patient_id"];
            if (payPatientIds) {
              res = res.filter((p) => payPatientIds.includes(p.patient_id));
            }
            return Promise.resolve({ data: res, error: null }).then(resolve);
          }

          if (table === "patients") {
            let res = [...patients];
            if (filters.eq["user_id"]) {
              res = res.filter((p) => p["user_id"] === filters.eq["user_id"]);
            }
            if (filters.eq["clinic_id"]) {
              res = res.filter((p) => p.clinic_id === filters.eq["clinic_id"]);
            }
            return Promise.resolve({ data: res, error: null }).then(resolve);
          }

          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };

      return chain;
    },

    getInvoices: () => invoices,
    getInvoiceItems: () => invoiceItems,
    getPayments: () => payments,
    getAuditLogs: () => auditLogs,
  };

  return db as unknown as Parameters<typeof createDirectInvoice>[0] & {
    getInvoices: () => MockRow[];
    getInvoiceItems: () => MockRow[];
    getPayments: () => MockRow[];
    getAuditLogs: () => MockRow[];
  };
}

describe("CAREFLOW AI — Direct Billing & Invoice Creation Test Suite", () => {
  // Test 1: Direct invoice creation without an appointment
  it("Requirement 1: Creates direct invoice without appointment_id or consultation_id", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    const invoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [{ description: "OPD Consultation", quantity: 1, unit_price: 350 }],
      finalize: true,
    });

    expect(invoice.id).toBeDefined();
    expect(invoice.appointment_id).toBeNull();
    expect(invoice.appointment).toBeNull();
    expect(invoice.status).toBe("ISSUED");
    expect(invoice.total_amount).toBe(350);

    // Verify stored row
    const stored = db.getInvoices()[0];
    expect(stored).toBeDefined();
    expect(stored?.["appointment_id"]).toBeNull();
  });

  // Test 2: Existing patient selection
  it("Requirement 2: Selects existing patient and associates details correctly", async () => {
    const db = createMockDirectBillingDb({ role: "OWNER" });

    const invoice = await createDirectInvoice(db, ownerUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [{ description: "General Checkup", quantity: 1, unit_price: 500 }],
      finalize: true,
    });

    expect(invoice.patient_id).toBe(patientId);
    expect(invoice.patient).toBeDefined();
    expect(invoice.patient?.first_name).toBe("Anita");
    expect(invoice.patient?.patient_number).toBe("P-1001");
  });

  // Test 3: Multiple custom invoice items
  it("Requirement 3: Supports multiple custom invoice items with descriptions", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    const invoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "General Consultation", quantity: 1, unit_price: 400 },
        { description: "Wound Dressing & Antiseptic", quantity: 2, unit_price: 150 },
        { description: "Blood Sugar Fasting & PP", quantity: 1, unit_price: 250 },
      ],
      finalize: true,
    });

    expect(invoice.items.length).toBe(3);
    // 400 + (2 * 150) + 250 = 950
    expect(invoice.subtotal).toBe(950);
    expect(invoice.total_amount).toBe(950);
  });

  // Test 4: Quantity and unit-price calculations
  it("Requirement 4: Accurate calculations for quantities and unit prices", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    const invoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "Surgical Gloves Box", quantity: 3, unit_price: 120.5 }, // 361.50
        { description: "Syringe 5ml Pack", quantity: 10, unit_price: 12.25 },   // 122.50
      ],
      finalize: true,
    });

    expect(invoice.subtotal).toBe(484);
    expect(invoice.total_amount).toBe(484);
    expect(invoice.amount_due).toBe(484);
  });

  // Test 5: Line-item and invoice-level discounts
  it("Requirement 5: Accurately computes line-item and overall invoice-level discounts", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    // Item 1: 500 gross, 50 line discount -> 450
    // Item 2: 300 gross, 0 line discount -> 300
    // Subtotal = 800
    // Line discounts = 50
    // Fixed Invoice discount = 100 -> Total discount = 150 -> Total payable = 650
    const invoiceFixed = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "Specialist Consultation", quantity: 1, unit_price: 500, discount: 50 },
        { description: "ECG Test", quantity: 1, unit_price: 300, discount: 0 },
      ],
      discountType: "FIXED",
      discountValue: 100,
      finalize: true,
    });

    expect(invoiceFixed.subtotal).toBe(800);
    expect(invoiceFixed.discount).toBe(150);
    expect(invoiceFixed.total_amount).toBe(650);

    // Percentage discount test: 10% on 800 gross - 50 line discount = 750 net before invoice discount.
    // 10% of 750 = 75 -> Total discount = 50 + 75 = 125 -> Final = 675
    const invoicePercent = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "Specialist Consultation", quantity: 1, unit_price: 500, discount: 50 },
        { description: "ECG Test", quantity: 1, unit_price: 300, discount: 0 },
      ],
      discountType: "PERCENTAGE",
      discountValue: 10,
      finalize: true,
    });

    expect(invoicePercent.subtotal).toBe(800);
    expect(invoicePercent.discount).toBe(125);
    expect(invoicePercent.total_amount).toBe(675);
  });

  // Test 6: Explicit ₹0 free items
  it("Requirement 6: Supports explicitly ₹0 free items with is_free: true", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    const invoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "Follow-up Consultation", quantity: 1, unit_price: 200 },
        { description: "Rx: Free Sample Multivitamin", quantity: 10, unit_price: 0, is_free: true },
      ],
      finalize: true,
    });

    expect(invoice.status).toBe("ISSUED");
    expect(invoice.subtotal).toBe(200);
    expect(invoice.total_amount).toBe(200);

    const freeItem = invoice.items.find((it) => it.description.includes("Multivitamin"));
    expect(freeItem).toBeDefined();
    expect(freeItem?.unit_price).toBe(0);
    expect(freeItem?.is_free).toBe(true);

    const storedItems = db.getInvoiceItems();
    const storedFreeItem = storedItems.find((it) => (it.description ?? "").includes("Multivitamin"));
    expect(storedFreeItem?.is_free).toBe(true);
  });

  // Test 7: Missing medicine price validation
  it("Requirement 7: Rejects finalization when medicine is unpriced (not explicit free)", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    await expect(
      createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "PATIENT",
        patientId,
        items: [
          { description: "Consultation Fee", quantity: 1, unit_price: 400 },
          { description: "Rx: Paracetamol 650mg", quantity: 10, unit_price: 0 }, // Unpriced (is_free not true)
        ],
        finalize: true,
      })
    ).rejects.toThrow("has a missing price. A valid unit price is required before finalizing.");
  });

  // Test 8: OWNER and STAFF authorization
  it("Requirement 8: Allows OWNER and STAFF, rejects unauthorized roles", async () => {
    const ownerDb = createMockDirectBillingDb({ role: "OWNER" });
    const staffDb = createMockDirectBillingDb({ role: "STAFF" });
    const doctorDb = createMockDirectBillingDb({ role: "DOCTOR" });
    const patientDb = createMockDirectBillingDb({ role: "PATIENT" });

    // OWNER can create direct invoice
    const ownerInv = await createDirectInvoice(ownerDb, ownerUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [{ description: "Owner OPD Fee", quantity: 1, unit_price: 500 }],
      finalize: true,
    });
    expect(ownerInv.id).toBeDefined();

    // STAFF can create direct invoice
    const staffInv = await createDirectInvoice(staffDb, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [{ description: "Staff OPD Fee", quantity: 1, unit_price: 300 }],
      finalize: true,
    });
    expect(staffInv.id).toBeDefined();

    // DOCTOR is refused
    await expect(
      createDirectInvoice(doctorDb, doctorUserId, clinicId, {
        clinicId,
        customerType: "PATIENT",
        patientId,
        items: [{ description: "Doctor OPD Fee", quantity: 1, unit_price: 300 }],
        finalize: true,
      })
    ).rejects.toThrow();

    // PATIENT is refused
    await expect(
      createDirectInvoice(patientDb, patientUserId, clinicId, {
        clinicId,
        customerType: "PATIENT",
        patientId,
        items: [{ description: "Patient OPD Fee", quantity: 1, unit_price: 300 }],
        finalize: true,
      })
    ).rejects.toThrow();
  });

  // Test 9: Cross-clinic isolation
  it("Requirement 9: Preserves cross-clinic tenant isolation", async () => {
    const db = createMockDirectBillingDb({
      role: "STAFF",
      callerClinicId: otherClinicId, // Caller belongs to otherClinicId
    });

    // Trying to bill patient from clinicId with otherClinicId fails membership/patient check
    await expect(
      createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "PATIENT",
        patientId,
        items: [{ description: "Cross Clinic OPD", quantity: 1, unit_price: 400 }],
        finalize: true,
      })
    ).rejects.toThrow();
  });

  // Test 10: Draft saving and invoice finalization
  it("Requirement 10: Supports saving as Draft and subsequent Finalization", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    // 1. Save as Draft with unpriced medicine
    const draftInv = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "OPD Consultation", quantity: 1, unit_price: 400 },
        { description: "Rx: Antibiotic Eye Drops", quantity: 1, unit_price: 0 }, // draft unpriced
      ],
      finalize: false,
    });

    expect(draftInv.status).toBe("DRAFT");
    expect(draftInv.issued_at).toBeNull();

    // 2. Finalize direct invoice
    const finalInv = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [
        { description: "OPD Consultation", quantity: 1, unit_price: 400 },
        { description: "Rx: Antibiotic Eye Drops", quantity: 1, unit_price: 120 },
      ],
      finalize: true,
    });

    expect(finalInv.status).toBe("ISSUED");
    expect(finalInv.issued_at).toBeDefined();
    expect(finalInv.total_amount).toBe(520);
  });

  // Test 11: Patient portal visibility & isolation
  it("Requirement 11: Direct patient invoices appear in Patient Portal; walk-in invoices are isolated", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    // Create 1 patient invoice and 1 walk-in invoice
    const patientInvoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [{ description: "Routine Consultation", quantity: 1, unit_price: 500 }],
      finalize: true,
    });

    const walkInInvoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "WALK_IN",
      customerName: "Walk-in Buyer",
      items: [{ description: "Rx: Cough Syrup", quantity: 2, unit_price: 85 }],
      finalize: true,
    });

    expect(patientInvoice.patient_id).toBe(patientId);
    expect(walkInInvoice.patient_id).toBeNull();

    // Query patient invoices for patientUserId
    const patientPortalInvoices = await listPatientInvoices(db, patientUserId, clinicId);

    // Patient sees their own invoice
    expect(patientPortalInvoices.some((inv) => inv.id === patientInvoice.id)).toBe(true);

    // Patient NEVER sees the walk-in customer invoice
    expect(patientPortalInvoices.some((inv) => inv.id === walkInInvoice.id)).toBe(false);
  });

  // Test 12: Payment collection compatibility
  it("Requirement 12: Integrates seamlessly with payment collection workflow", async () => {
    const db = createMockDirectBillingDb({ role: "STAFF" });

    const invoice = await createDirectInvoice(db, staffUserId, clinicId, {
      clinicId,
      customerType: "PATIENT",
      patientId,
      items: [{ description: "Blood Work Package", quantity: 1, unit_price: 800 }],
      finalize: true,
    });

    expect(invoice.amount_due).toBe(800);
    expect(invoice.amount_paid).toBe(0);

    // Collect partial payment of 300
    const partialPay = await recordInvoicePayment(db, staffUserId, clinicId, {
      clinicId,
      invoiceId: invoice.id,
      amount: 300,
      payment_method: "UPI",
      transaction_reference: "UPI-TEST-1234",
    });

    expect(partialPay.invoice.amount_paid).toBe(300);
    expect(partialPay.invoice.amount_due).toBe(500);
    expect(partialPay.invoice.status).toBe("PARTIALLY_PAID");

    // Collect remaining balance of 500
    const fullPay = await recordInvoicePayment(db, staffUserId, clinicId, {
      clinicId,
      invoiceId: invoice.id,
      amount: 500,
      payment_method: "CASH",
    });

    expect(fullPay.invoice.amount_paid).toBe(800);
    expect(fullPay.invoice.amount_due).toBe(0);
    expect(fullPay.invoice.status).toBe("PAID");
  });

  // Additional Requirement: Walk-in Customers / OTC Medicine Sales Tests
  describe("Walk-in Customers & OTC Medicine Sales", () => {
    it("creates walk-in invoice without registering patient (optional name & phone provided)", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const walkIn = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        customerName: "Ramesh Gupta",
        customerPhone: "9123456789",
        items: [
          { description: "Rx: Paracetamol 650mg", quantity: 2, unit_price: 30 },
          { description: "Rx: Antacid Gel", quantity: 1, unit_price: 90 },
        ],
        finalize: true,
      });

      expect(walkIn.customer_type).toBe("WALK_IN");
      expect(walkIn.customer_name).toBe("Ramesh Gupta");
      expect(walkIn.customer_phone).toBe("9123456789");
      expect(walkIn.patient_id).toBeNull();
      expect(walkIn.patient).toBeNull();
      expect(walkIn.total_amount).toBe(150);
      expect(walkIn.status).toBe("ISSUED");
    });

    it("creates basic walk-in invoice with NO customer name or phone (defaults appropriately)", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const walkIn = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        items: [
          { description: "First Aid Bandages", quantity: 5, unit_price: 20 },
        ],
        finalize: true,
      });

      expect(walkIn.customer_type).toBe("WALK_IN");
      expect(walkIn.customer_name).toBeNull();
      expect(walkIn.customer_phone).toBeNull();
      expect(walkIn.patient_id).toBeNull();
      expect(walkIn.total_amount).toBe(100);
      expect(walkIn.invoice_number).toMatch(/^INV-\d{8}-[A-Z0-9]+$/);
    });

    it("supports OTC medicine sale combining free and paid medicines with discounts", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const otcSale = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        customerName: "Sneha Rao",
        items: [
          { description: "Rx: Paracetamol 500mg", quantity: 3, unit_price: 25, discount: 5 }, // 75 - 5 = 70
          { description: "Rx: Free Vitamin C Sample", quantity: 5, unit_price: 0, is_free: true }, // 0
          { description: "Rx: Cough Lozenges", quantity: 2, unit_price: 50, discount: 0 },    // 100
        ],
        discountType: "FIXED",
        discountValue: 20, // invoice discount
        finalize: true,
      });

      // Subtotal = 75 + 0 + 100 = 175
      // Line discount = 5, invoice discount = 20 -> Total discount = 25
      // Total amount = 150
      expect(otcSale.subtotal).toBe(175);
      expect(otcSale.discount).toBe(25);
      expect(otcSale.total_amount).toBe(150);
      expect(otcSale.status).toBe("ISSUED");

      const freeSample = otcSale.items.find((it) => it.description.includes("Sample"));
      expect(freeSample?.is_free).toBe(true);
      expect(freeSample?.unit_price).toBe(0);
    });

    it("supports payment collection on walk-in customer invoice", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const walkIn = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        customerName: "Karan Johar",
        items: [{ description: "Rx: Pain Relief Spray", quantity: 1, unit_price: 250 }],
        finalize: true,
      });

      const payment = await recordInvoicePayment(db, staffUserId, clinicId, {
        clinicId,
        invoiceId: walkIn.id,
        amount: 250,
        payment_method: "CARD",
      });

      expect(payment.invoice.status).toBe("PAID");
      expect(payment.invoice.amount_due).toBe(0);
      expect(payment.invoice.amount_paid).toBe(250);
      expect(payment.payment.patient_id).toBeNull();
    });

    it("retrieves walk-in invoices in clinic dashboard list alongside patient invoices", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "PATIENT",
        patientId,
        items: [{ description: "Regular OPD", quantity: 1, unit_price: 400 }],
        finalize: true,
      });

      await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        customerName: "Walk-in Buyer",
        items: [{ description: "OTC Ointment", quantity: 1, unit_price: 150 }],
        finalize: true,
      });

      const clinicInvoices = await listClinicInvoices(db, staffUserId, clinicId);
      expect(clinicInvoices.length).toBe(2);

      const patientInv = clinicInvoices.find((i) => i.customer_type === "PATIENT");
      const walkInInv = clinicInvoices.find((i) => i.customer_type === "WALK_IN");

      expect(patientInv?.patient?.first_name).toBe("Anita");
      expect(walkInInv?.patient).toBeNull();
      expect(walkInInv?.customer_name).toBe("Walk-in Buyer");
    });
  });

  // ─── Regression Tests for Walk-in Fix ────────────────────────────────────────
  describe("Regression: Walk-in invoice trigger fix", () => {
    it("Reg-1: Walk-in DRAFT with blank name and phone persists patient_id = null", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const draft = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        // No customerName or customerPhone supplied
        items: [{ description: "Antiseptic Cream", quantity: 1, unit_price: 0 }], // unpriced draft
        finalize: false,
      });

      expect(draft.status).toBe("DRAFT");
      expect(draft.patient_id).toBeNull();
      expect(draft.customer_type).toBe("WALK_IN");
      expect(draft.customer_name).toBeNull();
      expect(draft.customer_phone).toBeNull();

      // Stored invoice row also has null patient_id
      const stored = db.getInvoices().find((i) => i.id === draft.id);
      expect(stored).toBeDefined();
      expect(stored?.patient_id).toBeNull();
    });

    it("Reg-2: Walk-in DRAFT with optional customer details persists correctly", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const draft = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        customerName: "Priya Nair",
        customerPhone: "9000000001",
        items: [
          { description: "Glucose IV Set", quantity: 2, unit_price: 0 }, // unpriced, saved as draft
        ],
        finalize: false,
      });

      expect(draft.status).toBe("DRAFT");
      expect(draft.patient_id).toBeNull();
      expect(draft.customer_type).toBe("WALK_IN");
      expect(draft.customer_name).toBe("Priya Nair");
      expect(draft.customer_phone).toBe("9000000001");
    });

    it("Reg-3: Registered-patient invoice creates successfully with valid patient", async () => {
      const db = createMockDirectBillingDb({ role: "OWNER" });

      const inv = await createDirectInvoice(db, ownerUserId, clinicId, {
        clinicId,
        customerType: "PATIENT",
        patientId,
        items: [{ description: "Specialist Consultation", quantity: 1, unit_price: 700 }],
        finalize: true,
      });

      expect(inv.patient_id).toBe(patientId);
      expect(inv.customer_type).toBe("PATIENT");
      expect(inv.status).toBe("ISSUED");
      expect(inv.total_amount).toBe(700);
    });

    it("Reg-4: Rejects PATIENT invoice when patient belongs to a different clinic", async () => {
      // The DB mock has patients from clinicId only. Attempting to use patientId with
      // otherClinicId as the target clinic fails patient ownership check.
      const db = createMockDirectBillingDb({
        role: "STAFF",
        callerClinicId: clinicId, // caller belongs to clinicId, so auth passes
        initialPatients: [
          {
            id: patientId,
            user_id: patientUserId,
            clinic_id: clinicId, // patient belongs to clinicId, NOT otherClinicId
            patient_number: "P-1001",
            first_name: "Anita",
            last_name: "Sharma",
            phone: "9876543210",
            created_at: "2026-10-01T10:00:00Z",
          },
        ],
      });

      // Attempt to create invoice for otherClinicId using a patient from clinicId — must fail
      await expect(
        createDirectInvoice(db, staffUserId, otherClinicId, {
          clinicId: otherClinicId,
          customerType: "PATIENT",
          patientId,
          items: [{ description: "Cross-clinic billing attempt", quantity: 1, unit_price: 500 }],
          finalize: true,
        })
      ).rejects.toThrow();
    });

    it("Reg-5: Walk-in invoice persists patient_id = null in stored DB row", async () => {
      const db = createMockDirectBillingDb({ role: "STAFF" });

      const inv = await createDirectInvoice(db, staffUserId, clinicId, {
        clinicId,
        customerType: "WALK_IN",
        customerName: "Suresh Verma",
        items: [{ description: "Wound Dressing Kit", quantity: 1, unit_price: 180 }],
        finalize: true,
      });

      // Application return value
      expect(inv.patient_id).toBeNull();

      // Raw stored row in mock DB
      const storedRow = db.getInvoices().find((i) => i.id === inv.id);
      expect(storedRow).toBeDefined();
      expect(storedRow?.patient_id).toBeNull();
      expect(storedRow?.customer_type).toBe("WALK_IN");
    });

    it("Reg-6: Fails closed on caller RLS error during invoice or item creation without bypassing RLS", async () => {
      const rlsFailingDb = {
        rpc: async () => ({ data: true, error: null }),
        from: (table: string) => {
          const chain: Record<string, unknown> = {
            select: () => chain,
            insert: () => chain,
            update: () => chain,
            delete: () => chain,
            eq: () => chain,
            maybeSingle: async () => {
              if (table === "profiles") {
                return { data: { platform_role: "USER", status: "ACTIVE" }, error: null };
              }
              if (table === "clinic_members") {
                return { data: { role: "STAFF", status: "ACTIVE" }, error: null };
              }
              return { data: null, error: null };
            },
            single: async () => {
              if (table === "invoices") {
                return { data: null, error: { code: "42501", message: "new row violates row-level security policy" } };
              }
              return { data: null, error: null };
            },
            then: (resolve: (val: unknown) => void) => resolve({ data: [], error: null }),
          };
          return chain;
        },
      } as unknown as Parameters<typeof createDirectInvoice>[0];

      await expect(
        createDirectInvoice(rlsFailingDb, staffUserId, clinicId, {
          clinicId,
          customerType: "WALK_IN",
          customerName: "RLS Denied Walk-In",
          items: [{ description: "Consult", quantity: 1, unit_price: 200 }],
          finalize: true,
        })
      ).rejects.toThrow("row-level security policy");
    });
  });
});
