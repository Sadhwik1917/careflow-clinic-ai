import * as React from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Receipt,
  User,
  Users,
  ShoppingBag,
  Plus,
  Trash2,
  Search,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Loader2,
  ArrowLeft,
  Percent,
  Tag,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { appointmentPatientsQuery } from "@/lib/appointment-queries";
import { createDirectInvoiceFn } from "@/lib/clinical.functions";
import {
  calculateInvoiceTotals,
  formatINR,
  roundCurrency,
  type DiscountType,
} from "@/lib/billing-calculations";
import { toast } from "@/lib/toast";

export interface DirectInvoiceFormProps {
  userId: string;
  clinicId: string;
  role: "OWNER" | "STAFF";
  onSuccess?: (invoiceId: string) => void;
  onCancel?: () => void;
}

export interface DirectInvoiceItem {
  id?: string;
  description: string;
  quantity: string | number;
  unit_price: string | number;
  discount: string | number;
  is_free?: boolean;
}

export function DirectInvoiceForm({
  userId,
  clinicId,
  role,
  onSuccess,
  onCancel,
}: DirectInvoiceFormProps) {
  const queryClient = useQueryClient();

  // Customer Type State: PATIENT vs WALK_IN
  const [customerType, setCustomerType] = React.useState<"PATIENT" | "WALK_IN">("PATIENT");

  // Patient Selection State
  const [patientSearch, setPatientSearch] = React.useState("");
  const [selectedPatientId, setSelectedPatientId] = React.useState("");
  const [selectedPatient, setSelectedPatient] = React.useState<{
    id: string;
    first_name: string;
    last_name?: string | null;
    patient_number?: string | null;
    phone?: string | null;
  } | null>(null);

  // Walk-in Customer details
  const [walkInName, setWalkInName] = React.useState("");
  const [walkInPhone, setWalkInPhone] = React.useState("");

  // Items State
  const [items, setItems] = React.useState<DirectInvoiceItem[]>([
    {
      description: "",
      quantity: "1",
      unit_price: "",
      discount: "0",
      is_free: false,
    },
  ]);

  // Invoice-level discount
  const [discountType, setDiscountType] = React.useState<DiscountType>("FIXED");
  const [discountValue, setDiscountValue] = React.useState<string>("0");
  const [notes, setNotes] = React.useState<string>("");

  // Search patients query
  const { data: patientsData, isLoading: loadingPatients } = useQuery({
    ...appointmentPatientsQuery(userId, clinicId, { search: patientSearch, page: 0 }),
    enabled: customerType === "PATIENT" && !selectedPatientId,
  });

  const searchedPatients = patientsData?.rows ?? [];

  // Live Calculations using central billing engine
  const liveTotals = React.useMemo(() => {
    return calculateInvoiceTotals({
      items: items.map((it) => {
        const isExplicitFree = Boolean(
          it.is_free ||
          (it.unit_price !== "" && Number(it.unit_price) === 0)
        );
        return {
          description: it.description,
          quantity: it.quantity === "" ? 0 : Number(it.quantity) || 0,
          unit_price: isExplicitFree ? 0 : (it.unit_price === "" ? "" : Number(it.unit_price)),
          discount: it.discount === "" ? 0 : Number(it.discount) || 0,
          is_free: isExplicitFree,
        };
      }),
      discountType,
      discountValue: discountValue === "" ? 0 : parseFloat(discountValue) || 0,
      amountPaid: 0,
    });
  }, [items, discountType, discountValue]);

  // Item handlers
  const handleItemChange = (index: number, field: keyof DirectInvoiceItem, val: string | number) => {
    setItems((prev) => {
      const copy = [...prev];
      const item = { ...copy[index]! };
      const strVal = String(val);

      if (field === "description") {
        item.description = strVal;
      } else if (field === "quantity") {
        if (strVal === "") {
          item.quantity = "";
        } else {
          const num = parseFloat(strVal);
          if (!Number.isNaN(num) && num >= 0) {
            item.quantity = strVal;
          }
        }
      } else if (field === "unit_price") {
        if (strVal === "") {
          item.unit_price = "";
          item.is_free = false;
        } else {
          const num = parseFloat(strVal);
          if (!Number.isNaN(num) && num >= 0) {
            item.unit_price = strVal;
            item.is_free = num === 0;
          }
        }
      } else if (field === "discount") {
        if (strVal === "") {
          item.discount = "";
        } else {
          const num = parseFloat(strVal);
          if (!Number.isNaN(num) && num >= 0) {
            item.discount = strVal;
          }
        }
      }

      copy[index] = item;
      return copy;
    });
  };

  const handleAddItem = () => {
    setItems((prev) => [
      ...prev,
      {
        description: "",
        quantity: "1",
        unit_price: "",
        discount: "0",
        is_free: false,
      },
    ]);
  };

  const handleRemoveItem = (index: number) => {
    if (items.length <= 1) {
      toast.error("Invoice must have at least one billable item.");
      return;
    }
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  const handleInvoiceDiscountChange = (val: string) => {
    if (val === "") {
      setDiscountValue("");
      return;
    }
    const num = parseFloat(val);
    if (!Number.isNaN(num) && num >= 0) {
      if (discountType === "PERCENTAGE" && num > 100) {
        setDiscountValue("100");
      } else {
        setDiscountValue(val);
      }
    }
  };

  // Mutation to create direct invoice
  const createInvoiceMutation = useMutation({
    mutationFn: async (finalize: boolean) => {
      // 1. Customer validation
      if (customerType === "PATIENT") {
        if (!selectedPatientId) {
          throw new Error("Please select an existing clinic patient to proceed.");
        }
      }

      // 2. Items validation
      if (items.length === 0) {
        throw new Error("Please add at least one billable item to the invoice.");
      }

      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        if (!it.description.trim()) {
          throw new Error(`Item #${i + 1} is missing a description.`);
        }
        const qtyNum = it.quantity === "" ? 0 : Number(it.quantity);
        const unitPriceNum = it.unit_price === "" ? 0 : Number(it.unit_price);
        const discNum = it.discount === "" ? 0 : Number(it.discount);

        if (Number.isNaN(qtyNum) || qtyNum <= 0) {
          throw new Error(`Quantity for '${it.description || "item"}' must be greater than 0.`);
        }
        if (Number.isNaN(unitPriceNum) || unitPriceNum < 0) {
          throw new Error(`Unit price for '${it.description || "item"}' cannot be negative.`);
        }
        if (Number.isNaN(discNum) || discNum < 0) {
          throw new Error(`Discount for '${it.description || "item"}' cannot be negative.`);
        }
        const gross = roundCurrency(unitPriceNum * qtyNum);
        if (discNum > gross) {
          throw new Error(
            `Discount for '${it.description}' cannot exceed the gross line total (${formatINR(gross)}).`
          );
        }

        if (finalize) {
          const isExplicitFree = Boolean(
            it.is_free ||
            (it.unit_price !== "" && Number(it.unit_price) === 0)
          );
          if (it.unit_price === "" && !isExplicitFree) {
            throw new Error(`Item '${it.description}' has no price. Enter a valid amount before finalizing the invoice.`);
          }
          const isMed =
            it.description.toLowerCase().startsWith("rx:") ||
            it.description.toLowerCase().includes("medicine");
          if (isMed && unitPriceNum === 0 && !isExplicitFree) {
            throw new Error(`Item '${it.description}' has no price. Enter a valid amount before finalizing the invoice.`);
          }
        }
      }

      const discVal = discountValue === "" ? 0 : parseFloat(discountValue);
      if (Number.isNaN(discVal) || discVal < 0) {
        throw new Error("Invoice discount cannot be negative.");
      }
      if (discountType === "PERCENTAGE" && (discVal < 0 || discVal > 100)) {
        throw new Error("Percentage discount must be between 0% and 100%.");
      }

      return createDirectInvoiceFn({
        data: {
          clinicId,
          customerType,
          patientId: customerType === "PATIENT" ? selectedPatientId : null,
          customerName: customerType === "WALK_IN" ? (walkInName.trim() || null) : null,
          customerPhone: customerType === "WALK_IN" ? (walkInPhone.trim() || null) : null,
          items: items.map((it) => {
            const isExplicitFree = Boolean(
              it.is_free ||
              (it.unit_price !== "" && Number(it.unit_price) === 0)
            );
            return {
              description: it.description.trim(),
              quantity: Number(it.quantity) || 1,
              unit_price: isExplicitFree ? 0 : (it.unit_price === "" ? 0 : Number(it.unit_price)),
              discount: Number(it.discount) || 0,
              is_free: isExplicitFree,
            };
          }),
          discountType,
          discountValue: discVal,
          finalize,
          notes: notes.trim() || null,
        },
      });
    },
    onSuccess: (data, finalize) => {
      const invNum = data.invoice_number || data.id.substring(0, 8).toUpperCase();
      if (finalize) {
        toast.success(
          `Invoice #${invNum} finalized and issued! Total payable: ${formatINR(data.total_amount)}.`
        );
      } else {
        toast.success(`Draft invoice #${invNum} saved successfully.`);
      }
      queryClient.invalidateQueries({
        queryKey: ["clinic-invoices", clinicId],
      });
      if (onSuccess) {
        onSuccess(data.id);
      }
    },
    onError: (err: Error) => {
      toast.error(err?.message || "Failed to create invoice.");
    },
  });

  return (
    <div className="space-y-6">
      {/* Header and Back Link */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <button
              type="button"
              onClick={onCancel}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs font-medium cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to Invoices
            </button>
          </div>
          <h2 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Receipt className="h-5 w-5 text-primary" />
            Direct Billing &amp; Invoice Creation
          </h2>
          <p className="text-xs text-muted-foreground">
            Generate direct clinic invoices for registered patients or walk-in OTC medicine sales without an appointment.
          </p>
        </div>
      </div>

      {/* 1. Customer Type Selector */}
      <div className="space-y-4 p-5 rounded-xl border bg-card shadow-xs">
        <div className="flex items-center justify-between">
          <Label className="text-sm font-semibold flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            Customer / Patient Type *
          </Label>
          <div className="flex items-center gap-2 p-1 rounded-lg bg-muted/60 border text-xs">
            <button
              type="button"
              onClick={() => {
                setCustomerType("PATIENT");
              }}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 cursor-pointer ${
                customerType === "PATIENT"
                  ? "bg-background text-foreground shadow-xs font-semibold"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <User className="h-3.5 w-3.5" />
              Existing Patient
            </button>
            <button
              type="button"
              onClick={() => {
                setCustomerType("WALK_IN");
              }}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 cursor-pointer ${
                customerType === "WALK_IN"
                  ? "bg-background text-foreground shadow-xs font-semibold"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <ShoppingBag className="h-3.5 w-3.5" />
              Walk-in / OTC Sale
            </button>
          </div>
        </div>

        {/* Existing Patient Selection Mode */}
        {customerType === "PATIENT" && (
          <div className="space-y-3 pt-2">
            {selectedPatient ? (
              <div className="flex items-center justify-between p-3.5 rounded-lg border bg-muted/30">
                <div className="flex items-center gap-3">
                  <div className="h-9 w-9 rounded-full bg-primary/10 text-primary flex items-center justify-center font-bold text-sm">
                    {selectedPatient.first_name[0]?.toUpperCase() || "P"}
                  </div>
                  <div>
                    <div className="font-semibold text-foreground text-sm flex items-center gap-2">
                      <span>
                        {selectedPatient.first_name} {selectedPatient.last_name || ""}
                      </span>
                      {selectedPatient.patient_number && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-4 font-mono">
                          #{selectedPatient.patient_number}
                        </Badge>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {selectedPatient.phone ? `Phone: ${selectedPatient.phone}` : "No phone recorded"}
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSelectedPatient(null);
                    setSelectedPatientId("");
                  }}
                  className="text-xs h-8"
                >
                  Change Patient
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    placeholder="Search existing patient by name, patient ID, or phone..."
                    value={patientSearch}
                    onChange={(e) => setPatientSearch(e.target.value)}
                    className="pl-9 h-10"
                    autoFocus
                  />
                </div>

                {loadingPatients ? (
                  <div className="flex items-center justify-center py-6 text-xs text-muted-foreground border rounded-lg bg-card/50">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin text-primary" />
                    Searching clinic patients...
                  </div>
                ) : searchedPatients.length > 0 ? (
                  <div className="max-h-56 overflow-y-auto divide-y rounded-lg border bg-card shadow-xs">
                    {searchedPatients.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setSelectedPatient(p);
                          setSelectedPatientId(p.id);
                        }}
                        className="flex w-full items-center justify-between p-3 text-left text-xs transition-colors hover:bg-muted/50 cursor-pointer"
                      >
                        <div>
                          <div className="font-semibold text-foreground text-sm">
                            {p.first_name} {p.last_name || ""}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-0.5">
                            {p.patient_number ? `ID: #${p.patient_number}` : ""}
                            {p.phone ? ` • ${p.phone}` : ""}
                          </div>
                        </div>
                        <Badge variant="outline" className="text-[10px] text-primary border-primary/30">
                          Select
                        </Badge>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="p-4 text-center border border-dashed rounded-lg bg-muted/20 space-y-1">
                    <p className="text-xs font-medium text-foreground">
                      {patientSearch ? "No registered patients found matching your search." : "Type above to search existing clinic patients."}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      Direct patient invoices link directly to the patient&apos;s medical and billing record.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Walk-in Customer Mode */}
        {customerType === "WALK_IN" && (
          <div className="space-y-3 pt-2">
            <div className="p-3 rounded-lg border border-primary/20 bg-primary/5 text-xs text-primary space-y-1">
              <span className="font-semibold flex items-center gap-1.5">
                <ShoppingBag className="h-4 w-4" />
                Walk-in Customer / OTC Sale
              </span>
              <p className="text-muted-foreground text-[11px]">
                Allows billing without patient profile registration. Customer name and phone number are optional and will appear as &quot;Walk-in Customer&quot; if left empty.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="walk-in-name" className="text-xs font-semibold">
                  Customer Name (Optional)
                </Label>
                <Input
                  id="walk-in-name"
                  placeholder="e.g. Rajesh Kumar (or leave blank for Walk-in Customer)"
                  value={walkInName}
                  onChange={(e) => setWalkInName(e.target.value)}
                  className="h-9 text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="walk-in-phone" className="text-xs font-semibold">
                  Contact Phone (Optional)
                </Label>
                <Input
                  id="walk-in-phone"
                  placeholder="e.g. 9876543210"
                  value={walkInPhone}
                  onChange={(e) => setWalkInPhone(e.target.value)}
                  className="h-9 text-xs"
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 2. Billable Items Table */}
      <div className="space-y-4 p-5 rounded-xl border bg-card shadow-xs">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <Receipt className="h-4 w-4 text-primary" />
              Billable Items *
            </h3>
            <p className="text-[11px] text-muted-foreground">
              Add medications, consultation charges, lab tests, or procedures. Free medicines (₹0) are fully supported.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleAddItem}
            className="text-xs h-8 gap-1 border-primary/30 text-primary hover:border-primary"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Item
          </Button>
        </div>

        <div className="border rounded-lg overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-muted/60 border-b text-muted-foreground font-semibold">
              <tr>
                <th className="py-2.5 px-3 w-10 text-center">#</th>
                <th className="py-2.5 px-3 min-w-[200px]">Description / Medicine *</th>
                <th className="py-2.5 px-3 w-24">Qty *</th>
                <th className="py-2.5 px-3 w-32">Unit Price (₹)</th>
                <th className="py-2.5 px-3 w-28">Discount (₹)</th>
                <th className="py-2.5 px-3 w-28 text-right">Line Total</th>
                <th className="py-2.5 px-2 w-12 text-center"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {items.map((item, idx) => {
                const qty = item.quantity === "" ? 0 : Number(item.quantity) || 0;
                const unitPrice = item.unit_price === "" ? 0 : Number(item.unit_price) || 0;
                const disc = item.discount === "" ? 0 : Number(item.discount) || 0;
                const lineTotal = Math.max(0, roundCurrency(qty * unitPrice - disc));
                const isExplicitFree = Boolean(
                  item.is_free ||
                  (item.unit_price !== "" && Number(item.unit_price) === 0)
                );
                const isUnset = item.unit_price === "" && !isExplicitFree;

                return (
                  <tr key={idx} className="hover:bg-muted/10 transition-colors">
                    <td className="py-2.5 px-3 text-center text-muted-foreground font-mono">
                      {idx + 1}
                    </td>
                    <td className="py-2.5 px-3">
                      <Input
                        placeholder="e.g. Rx: Paracetamol 650mg, OPD Consultation, Dressing"
                        value={item.description}
                        onChange={(e) => handleItemChange(idx, "description", e.target.value)}
                        className="h-8 text-xs font-medium"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <Input
                        type="number"
                        min="1"
                        value={item.quantity}
                        onChange={(e) => handleItemChange(idx, "quantity", e.target.value)}
                        className="h-8 text-xs text-center"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="space-y-1">
                        <Input
                          type="number"
                          min="0"
                          step="any"
                          placeholder="0.00"
                          value={item.unit_price}
                          onChange={(e) => handleItemChange(idx, "unit_price", e.target.value)}
                          className={`h-8 text-xs font-medium ${
                            isExplicitFree
                              ? "border-emerald-500 bg-emerald-50/40 dark:bg-emerald-950/20 text-emerald-800 dark:text-emerald-300"
                              : ""
                          }`}
                        />
                        {isExplicitFree && (
                          <span className="text-[10px] text-emerald-700 dark:text-emerald-400 font-semibold block">
                            Free (₹0)
                          </span>
                        )}
                        {isUnset && (
                          <span className="text-[10px] text-amber-600 font-medium block">
                            Price needed
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-3">
                      <Input
                        type="number"
                        min="0"
                        step="any"
                        placeholder="0.00"
                        value={item.discount}
                        onChange={(e) => handleItemChange(idx, "discount", e.target.value)}
                        className="h-8 text-xs"
                      />
                    </td>
                    <td className="py-2.5 px-3 text-right font-semibold text-foreground whitespace-nowrap">
                      {isExplicitFree ? (
                        <span className="text-emerald-600 font-bold">₹0.00 (Free)</span>
                      ) : (
                        formatINR(lineTotal)
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-center">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => handleRemoveItem(idx)}
                        disabled={items.length <= 1}
                        className="h-7 w-7 text-muted-foreground hover:text-destructive cursor-pointer disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 3. Discount & Financial Summary Card */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Notes & Comments */}
        <div className="p-5 rounded-xl border bg-card shadow-xs space-y-3">
          <Label htmlFor="invoice-notes" className="text-xs font-semibold">
            Invoice Notes &amp; Clinical Terms (Optional)
          </Label>
          <textarea
            id="invoice-notes"
            rows={4}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Add internal billing remarks, payment instructions, or diagnostic notes..."
            className="w-full text-xs p-3 rounded-lg border bg-background focus:outline-none focus:ring-1 focus:ring-primary"
          />
        </div>

        {/* Financial Summary */}
        <div className="p-5 rounded-xl border bg-card shadow-xs space-y-3">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Financial Calculation Summary
          </h4>

          <div className="space-y-2 text-xs divide-y divide-border/60">
            <div className="flex justify-between items-center py-1">
              <span className="text-muted-foreground">Gross Line Items Total</span>
              <span className="font-semibold text-foreground">{formatINR(liveTotals.subtotal)}</span>
            </div>

            {liveTotals.totalLineDiscounts > 0 && (
              <div className="flex justify-between items-center py-1 text-emerald-600 font-medium">
                <span>Line-Item Discounts</span>
                <span>-{formatINR(liveTotals.totalLineDiscounts)}</span>
              </div>
            )}

            {/* Overall Invoice Discount Selector */}
            <div className="py-2 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Invoice Discount</span>
                <div className="flex items-center gap-1.5">
                  <Select
                    value={discountType}
                    onValueChange={(val) => setDiscountType(val as DiscountType)}
                  >
                    <SelectTrigger className="w-24 h-7 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="FIXED" className="text-xs">₹ Fixed</SelectItem>
                      <SelectItem value="PERCENTAGE" className="text-xs">% Percent</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    min="0"
                    max={discountType === "PERCENTAGE" ? 100 : liveTotals.subtotal}
                    value={discountValue}
                    onChange={(e) => handleInvoiceDiscountChange(e.target.value)}
                    className="w-24 h-7 text-xs text-right"
                  />
                </div>
              </div>
              {liveTotals.invoiceDiscount > 0 && (
                <div className="flex justify-between items-center text-emerald-600 text-[11px] font-medium">
                  <span>Discount Applied</span>
                  <span>-{formatINR(liveTotals.invoiceDiscount)}</span>
                </div>
              )}
            </div>

            <div className="flex justify-between items-center pt-3 text-base font-bold text-foreground">
              <span>Final Total Payable</span>
              <span className="text-primary text-xl font-extrabold">
                {formatINR(liveTotals.totalAmount)}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Warnings & Validation Alerts */}
      {liveTotals.hasMissingPrices && (
        <div className="p-3.5 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/20 text-amber-800 dark:text-amber-200 text-xs flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
          <div>
            <span className="font-semibold block">Missing Medicine Pricing</span>
            Some items do not have an explicit price. You can save this bill as a <strong>Draft</strong>, but all items must have a valid unit price (or explicit ₹0 Free) before it can be <strong>Finalized &amp; Issued</strong>.
          </div>
        </div>
      )}

      {/* 4. Action Buttons */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 border-t">
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={createInvoiceMutation.isPending}
          className="w-full sm:w-auto text-xs"
        >
          Cancel
        </Button>

        <div className="flex items-center gap-2.5 w-full sm:w-auto justify-end">
          <Button
            type="button"
            variant="secondary"
            onClick={() => createInvoiceMutation.mutate(false)}
            disabled={createInvoiceMutation.isPending}
            className="w-full sm:w-auto text-xs font-semibold"
          >
            {createInvoiceMutation.isPending ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                Saving Draft...
              </>
            ) : (
              "Save as Draft"
            )}
          </Button>

          <Button
            type="button"
            onClick={() => createInvoiceMutation.mutate(true)}
            disabled={createInvoiceMutation.isPending || liveTotals.hasMissingPrices}
            className="w-full sm:w-auto text-xs font-bold bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm"
          >
            {createInvoiceMutation.isPending ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                Finalizing Invoice...
              </>
            ) : (
              "Finalize & Issue Invoice"
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}
