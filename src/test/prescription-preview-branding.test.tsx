import { describe, it, expect, vi, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import * as React from "react";
import { PrescriptionPreviewDialog } from "@/components/careflow/prescription-preview-dialog";
import type { PrescriptionWithDetails } from "@/lib/clinical";
import {
  listDoctorPrescriptions,
  listPatientPrescriptions,
  getAppointmentClinicalContext,
} from "@/lib/clinical.server";

afterEach(cleanup);

const mockDoctor = {
  id: "doc-1",
  specialization: "Cardiology",
  department: "Cardiovascular Medicine",
  display_name: "Dr. Ananya Sharma",
};

const mockPatient = {
  id: "pat-1",
  patient_number: "P-10024",
  first_name: "Rohit",
  last_name: "Mehta",
  date_of_birth: "1988-04-12",
  gender: "MALE",
  phone: "+91 91234 56789",
};

const mockConsultation = {
  id: "consult-1",
  clinic_id: "clinic-apollo",
  appointment_id: "appt-1",
  patient_id: "pat-1",
  doctor_profile_id: "doc-1",
  status: "COMPLETED" as const,
  assessment: "Mild Hypertension and Sinus Tachycardia",
  chief_complaint: "Occasional chest tightness and palpitations",
  clinical_notes: "Reduce sodium intake, perform 30 min daily light cardio.",
  follow_up_date: "2026-12-01",
  follow_up_notes: "Repeat ECG and review BP log.",
  created_at: "2026-11-09T10:00:00Z",
  updated_at: "2026-11-09T10:30:00Z",
  completed_at: "2026-11-09T10:30:00Z",
  vitals: {
    id: "vitals-1",
    clinic_id: "clinic-apollo",
    appointment_id: "appt-1",
    consultation_id: "consult-1",
    patient_id: "pat-1",
    recorded_by: "user-1",
    recorded_at: "2026-11-09T09:45:00Z",
    systolic_bp: 138,
    diastolic_bp: 88,
    blood_pressure_systolic: 138,
    blood_pressure_diastolic: 88,
    heart_rate: 84,
    temperature: 98.6,
    respiratory_rate: 16,
    oxygen_saturation: 99,
    weight_kg: 72,
    height_cm: 175,
    height: 175,
    weight: 72,
    created_at: "2026-11-09T09:45:00Z",
    updated_at: "2026-11-09T09:45:00Z",
  },
};

const mockItems = [
  {
    id: "med-1",
    prescription_id: "rx-1",
    medicine_name: "Telmisartan 40mg",
    dosage: "40 mg",
    frequency: "1-0-0",
    meal_timing: "BEFORE_MEAL",
    duration: "30 days",
    instructions: "Take once daily in the morning",
    created_at: "2026-11-09T10:15:00Z",
  },
  {
    id: "med-2",
    prescription_id: "rx-1",
    medicine_name: "Metoprolol Succinate 25mg",
    dosage: "25 mg",
    frequency: "0-0-1",
    meal_timing: "AFTER_MEAL",
    duration: "15 days",
    instructions: "Take at bedtime with water",
    created_at: "2026-11-09T10:15:00Z",
  },
];

const mockPrescriptionWithBranding: PrescriptionWithDetails = {
  id: "rx-1",
  clinic_id: "clinic-apollo",
  consultation_id: "consult-1",
  doctor_profile_id: "doc-1",
  patient_id: "pat-1",
  prescription_date: "2026-11-09",
  status: "COMPLETED",
  instructions: "Maintain strict sodium restriction and follow medication schedule.",
  created_at: "2026-11-09T10:20:00Z",
  updated_at: "2026-11-09T10:30:00Z",
  clinic: {
    id: "clinic-apollo",
    name: "Apollo Multispecialty Clinic",
    display_name: "Apollo Heart & Specialty Center",
    logo_url: "https://example.com/branding/apollo-logo.png",
    address: "45 Jubilee Hills, Road No. 36",
    city: "Hyderabad",
    state: "Telangana",
    postal_code: "500033",
    phone: "+91 40 2360 7777",
    email: "care@apolloheartcenter.in",
  },
  doctor: mockDoctor,
  patient: mockPatient,
  consultation: mockConsultation,
  items: mockItems,
};

describe("CAREFLOW AI — Prescription Preview Dynamic Clinic Branding", () => {
  it("Requirement 1: Actual clinic display name is displayed in the preview", () => {
    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={mockPrescriptionWithBranding}
      />
    );

    // Displays the actual clinic's display name
    expect(
      screen.getByRole("heading", { name: "Apollo Heart & Specialty Center" })
    ).toBeDefined();

    // Must NEVER display the hardcoded placeholder
    expect(screen.queryByText(/CareFlow Medical Center/i)).toBeNull();
  });

  it("Requirement 2: Actual clinic logo is displayed when available with aspect-ratio preservation", () => {
    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={mockPrescriptionWithBranding}
      />
    );

    const logo = screen.getByRole("img", {
      name: /Apollo Heart & Specialty Center Logo/i,
    });
    expect(logo).toBeDefined();
    expect(logo.getAttribute("src")).toBe(
      "https://example.com/branding/apollo-logo.png"
    );
    // Verifies object-contain and height classes for non-distorted layout
    expect(logo.className).toContain("object-contain");
    expect(logo.className).toContain("h-12");
  });

  it("Requirement 2b: Renders a clean text-based clinic header when no logo exists", () => {
    const rxWithoutLogo: PrescriptionWithDetails = {
      ...mockPrescriptionWithBranding,
      clinic: {
        ...mockPrescriptionWithBranding.clinic!,
        logo_url: null,
      },
    };

    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={rxWithoutLogo}
      />
    );

    // No img rendered
    expect(screen.queryByRole("img")).toBeNull();
    // Clinic name is rendered
    expect(
      screen.getByRole("heading", { name: "Apollo Heart & Specialty Center" })
    ).toBeDefined();
  });

  it("Requirement 3: Actual address, phone, and email are displayed when available", () => {
    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={mockPrescriptionWithBranding}
      />
    );

    // Address formatted with street, city, state zip
    expect(
      screen.getByText(/45 Jubilee Hills, Road No. 36, Hyderabad, Telangana 500033/i)
    ).toBeDefined();

    // Phone number
    expect(screen.getByText("+91 40 2360 7777")).toBeDefined();

    // Email address
    expect(screen.getByText("care@apolloheartcenter.in")).toBeDefined();
  });

  it("Requirement 4: Missing optional branding fields are handled gracefully without empty labels or broken spacing", () => {
    const rxMinimalBranding: PrescriptionWithDetails = {
      ...mockPrescriptionWithBranding,
      clinic: {
        id: "clinic-apollo",
        name: "Sunrise Clinic",
        display_name: "Sunrise Healthcare",
        logo_url: null,
        address: null,
        city: null,
        state: null,
        postal_code: null,
        phone: null,
        email: null,
      },
    };

    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={rxMinimalBranding}
      />
    );

    // Clinic name is present
    expect(screen.getByRole("heading", { name: "Sunrise Healthcare" })).toBeDefined();

    // No empty tel, address, email, or bullet separators
    expect(screen.queryByText(/Tel:/i)).toBeNull();
    expect(screen.queryByText(/CareFlow Medical Center/i)).toBeNull();
    expect(screen.queryByText(/CareFlow Health Suite/i)).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("Requirement 5: A prescription cannot display branding from another clinic (Tenant Isolation)", () => {
    // Clinic B prescription viewed in Clinic A environment
    const rxClinicB: PrescriptionWithDetails = {
      ...mockPrescriptionWithBranding,
      clinic_id: "clinic-b",
      clinic: {
        id: "clinic-b",
        name: "Metro Wellness Clinic",
        display_name: "Metro Wellness Diagnostic Center",
        logo_url: "https://example.com/metro-logo.png",
        address: "77 Central Avenue",
        city: "Bengaluru",
        state: "Karnataka",
        postal_code: "560001",
        phone: "+91 80 5555 4444",
        email: "support@metrowellness.com",
      },
    };

    // Even if props or context attempted to pass Apollo clinic name
    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={rxClinicB}
        clinicName="Apollo Heart & Specialty Center"
        clinicAddress="45 Jubilee Hills"
        clinicPhone="+91 40 2360 7777"
      />
    );

    // Displays ONLY the prescription-associated clinic's branding (Metro Wellness)
    expect(
      screen.getByRole("heading", { name: "Metro Wellness Diagnostic Center" })
    ).toBeDefined();
    expect(screen.getByText(/77 Central Avenue/i)).toBeDefined();
    expect(screen.getByText("+91 80 5555 4444")).toBeDefined();
    expect(screen.getByText("support@metrowellness.com")).toBeDefined();

    // Must NOT display Apollo clinic branding from the override props
    expect(screen.queryByText(/Apollo Heart & Specialty Center/i)).toBeNull();
    expect(screen.queryByText(/45 Jubilee Hills/i)).toBeNull();
  });

  it("Requirement 6: The placeholder 'CareFlow Medical Center' is never used as fallback", () => {
    const rxNoBranding: PrescriptionWithDetails = {
      ...mockPrescriptionWithBranding,
      clinic: null,
    };

    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={rxNoBranding}
      />
    );

    // Must not contain "CareFlow Medical Center"
    expect(screen.queryByText(/CareFlow Medical Center/i)).toBeNull();
    expect(screen.queryByText(/CareFlow Health Suite/i)).toBeNull();
  });

  it("Requirement 7: Existing prescription preview and print functionality remains intact", () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});

    render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={mockPrescriptionWithBranding}
      />
    );

    // Document header
    expect(screen.getByText("e-Prescription Document")).toBeDefined();

    // Doctor information
    expect(screen.getByText("Dr. Ananya Sharma")).toBeDefined();
    expect(screen.getByText("Cardiology")).toBeDefined();
    expect(screen.getByText("Dept: Cardiovascular Medicine")).toBeDefined();
    expect(screen.getByText("Verified Medical Practitioner")).toBeDefined();

    // Patient Demographics
    expect(screen.getByText("Rohit Mehta")).toBeDefined();
    expect(screen.getByText(/#P-10024/i)).toBeDefined();
    expect(screen.getByText(/MALE/i)).toBeDefined();

    // Vitals recorded
    expect(screen.getByText(/138\/88/)).toBeDefined();
    expect(screen.getByText(/84/)).toBeDefined();

    // Diagnosis
    expect(
      screen.getByText("Mild Hypertension and Sinus Tachycardia")
    ).toBeDefined();

    // Prescribed Medications (Rx)
    expect(screen.getByText("Telmisartan 40mg")).toBeDefined();
    expect(screen.getByText("Metoprolol Succinate 25mg")).toBeDefined();
    expect(screen.getByText("Before Meal")).toBeDefined();
    expect(screen.getByText("After Meal")).toBeDefined();

    // Authorized Signature
    expect(screen.getByText("Dr. Dr. Ananya Sharma")).toBeDefined();
    expect(screen.getByText("Authorized Signature")).toBeDefined();

    // Print button triggers window.print()
    const printBtn = screen.getByRole("button", { name: /Print \/ Save PDF/i });
    fireEvent.click(printBtn);
    expect(printSpy).toHaveBeenCalledTimes(1);

    printSpy.mockRestore();
  });

  it("handles transitions between null and non-null prescription without React Hook ordering errors", () => {
    const { rerender } = render(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={null}
      />
    );
    expect(screen.queryByText("e-Prescription Document")).toBeNull();

    rerender(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={mockPrescriptionWithBranding}
      />
    );
    expect(screen.getByText("e-Prescription Document")).toBeDefined();
    expect(
      screen.getByRole("heading", { name: "Apollo Heart & Specialty Center" })
    ).toBeDefined();

    rerender(
      <PrescriptionPreviewDialog
        open={true}
        onOpenChange={() => {}}
        prescription={null}
      />
    );
    expect(screen.queryByText("e-Prescription Document")).toBeNull();
  });

  it("Server-side: listDoctorPrescriptions, listPatientPrescriptions, and getAppointmentClinicalContext include clinic branding", async () => {
    interface MockQueryChain {
      select: () => MockQueryChain;
      eq: () => MockQueryChain;
      neq: () => MockQueryChain;
      in: () => MockQueryChain;
      order: () => MockQueryChain;
      maybeSingle: () => Promise<{ data: unknown; error: null }>;
      single: () => Promise<{ data: unknown; error: null }>;
      then: (resolve: (val: { data: unknown; error: null }) => void) => void;
    }

    const mockDb = {
      rpc: vi.fn(async () => ({ data: true, error: null })),
      from: (table: string) => {
        const chain: MockQueryChain = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          neq: vi.fn(() => chain),
          in: vi.fn(() => chain),
          order: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => {
            if (table === "profiles") {
              return { data: { platform_role: "USER", status: "ACTIVE" }, error: null };
            }
            if (table === "clinic_members") {
              return { data: { role: "OWNER", status: "ACTIVE" }, error: null };
            }
            if (table === "doctor_profiles") {
              return { data: { id: "doc-1", user_id: "user-1", clinic_id: "clinic-1" }, error: null };
            }
            if (table === "consultations") {
              return { data: mockConsultation, error: null };
            }
            if (table === "prescriptions") {
              return { data: { id: "rx-1", clinic_id: "clinic-1" }, error: null };
            }
            return { data: null, error: null };
          }),
          single: vi.fn(async () => {
            if (table === "appointments") {
              return {
                data: {
                  id: "appt-1",
                  clinic_id: "clinic-1",
                  patient_id: "pat-1",
                  doctor_profile_id: "doc-1",
                  status: "CHECKED_IN",
                  scheduled_start: "2026-11-09T10:00:00Z",
                  scheduled_end: "2026-11-09T10:30:00Z",
                  reason: "Routine checkup",
                  notes: null,
                  patient: mockPatient,
                  doctor: {
                    id: "doc-1",
                    specialization: "General Medicine",
                    department: "OPD",
                    user_id: "user-1",
                  },
                  clinic: {
                    id: "clinic-1",
                    name: "Apex Healthcare",
                    display_name: "Apex Healthcare Clinic",
                    logo_url: "https://example.com/logo.png",
                    address: "123 Main St",
                    phone: "+91 99999 88888",
                    email: "info@apex.com",
                  },
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
          then: (resolve: (val: { data: unknown; error: null }) => void) => {
            if (table === "patients") {
              resolve({
                data: [{ id: "pat-1", clinic_id: "clinic-1", user_id: "user-pat" }],
                error: null,
              });
              return;
            }
            if (table === "prescriptions") {
              resolve({
                data: [
                  {
                    id: "rx-1",
                    clinic_id: "clinic-1",
                    consultation_id: "consult-1",
                    doctor_profile_id: "doc-1",
                    patient_id: "pat-1",
                    prescription_date: "2026-11-09",
                    status: "COMPLETED",
                    instructions: null,
                    created_at: "2026-11-09T10:00:00Z",
                    updated_at: "2026-11-09T10:00:00Z",
                    clinic: {
                      id: "clinic-1",
                      name: "Apex Healthcare",
                      display_name: "Apex Healthcare Clinic",
                      logo_url: "https://example.com/logo.png",
                      address: "123 Main St",
                      phone: "+91 99999 88888",
                      email: "info@apex.com",
                    },
                    patient: mockPatient,
                    doctor: {
                      id: "doc-1",
                      specialization: "General Medicine",
                      department: "OPD",
                      user_id: "user-1",
                    },
                    consultation: mockConsultation,
                  },
                ],
                error: null,
              });
              return;
            }
            if (table === "prescription_items") {
              resolve({ data: mockItems, error: null });
              return;
            }
            resolve({ data: [], error: null });
          },
        };
        return chain;
      },
    };

    const typedDb = mockDb as unknown as SupabaseClient<Database>;

    // 1. Check listDoctorPrescriptions
    const docPrescriptions = await listDoctorPrescriptions(
      typedDb,
      "user-1",
      "clinic-1"
    );
    expect(docPrescriptions.length).toBe(1);
    expect(docPrescriptions[0]!.clinic).toBeDefined();
    expect(docPrescriptions[0]!.clinic?.display_name).toBe("Apex Healthcare Clinic");

    // 2. Check listPatientPrescriptions
    const patPrescriptions = await listPatientPrescriptions(
      typedDb,
      "user-pat",
      "clinic-1"
    );
    expect(patPrescriptions.length).toBe(1);
    expect(patPrescriptions[0]!.clinic).toBeDefined();
    expect(patPrescriptions[0]!.clinic?.display_name).toBe("Apex Healthcare Clinic");

    // 3. Check getAppointmentClinicalContext
    const clinicalContext = await getAppointmentClinicalContext(
      typedDb,
      "user-1",
      "clinic-1",
      "appt-1"
    );
    expect(clinicalContext.clinic).toBeDefined();
    expect(clinicalContext.clinic?.display_name).toBe("Apex Healthcare Clinic");
  });
});
