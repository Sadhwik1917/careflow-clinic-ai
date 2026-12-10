import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  selfRegistrationSchema,
  resendActivationSchema,
  type SelfRegistrationInput,
} from "@/lib/patient-registration";
import {
  createPatientRegistrationUrl,
  validatePatientRegistrationPayload,
} from "@/lib/qr-payload";

// Setup state for mocks
type MockRow = {
  id?: string;
  user_id?: string | null;
  email?: string | null;
  status?: string;
  type?: string;
  clinic_id?: string;
  first_name?: string;
  last_name?: string;
  redirectTo?: string;
  user_metadata?: {
    display_name?: string;
    registration_patient_id?: string;
    registration_clinic_id?: string;
    [key: string]: unknown;
  };
  event_type?: string;
  created_at?: string;
  connected?: boolean;
  senderEmail?: string;
  options?: {
    data?: {
      display_name?: string;
      registration_patient_id?: string;
      registration_clinic_id?: string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  attributes?: {
    user_metadata?: {
      registration_patient_id?: string;
      registration_clinic_id?: string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  recipientEmail?: string;
  clinicId?: string;
  clinicName?: string;
  actionLink?: string;
  data?: { user_id?: string | null; [key: string]: unknown };
  action?: string;
  metadata?: Record<string, unknown>;
  registration_number?: unknown;
  owner_user_id?: unknown;
  subscription?: unknown;
  [key: string]: unknown;
};
let mockClinicData: MockRow | null = null;
let mockVerificationData: MockRow | null = { status: "APPROVED" };
let mockSubscriptionClinicsData: MockRow[] = [
  { subscription: { status: "ACTIVE", trial_end_date: null } },
];
let mockVerificationEventsData: MockRow[] = [{ event_type: "APPROVED", created_at: "2026-10-29T00:00:00Z" }];
let mockClinicReverificationsData: MockRow | null = null;

let mockExistingPatient: MockRow | null = null;
let mockInsertedPatient: MockRow | null = null;
let mockInviteError: { message: string } | null = null;
let mockGenerateLinkError: { message: string; status?: number } | null = null;
let mockGenerateLinkUser: MockRow | null = null;
let mockUserAlreadyConfirmed = false;
let mockUnlinkedPatients: MockRow[] = [];
const mockExistingMember: MockRow | null = null;
let mockProfile: MockRow | null = null;
let mockAuthUser: MockRow | null = null;
let mockTargetPatient: MockRow | null = null;
let mockAlreadyLinkedClinicPatient: MockRow | null = null;
let mockAtomicClaimSuccess = true;
const auditLogs: MockRow[] = [];
const memberInserts: MockRow[] = [];
const patientUpdates: MockRow[] = [];
const patientDeletes: MockRow[] = [];
let inviteCalls: MockRow[] = [];
let generateLinkCalls: MockRow[] = [];
let updateUserCalls: MockRow[] = [];
let gmailSendCalls: MockRow[] = [];
let mockGmailStatus: MockRow = { connected: true, status: "CONNECTED", senderEmail: "clinic@gmail.com" };
let mockGmailSendError: { message: string } | null = null;

const mockDb = {
  from: (table: string) => {
    const filters: Record<string, unknown> = {};
    let isUpdate = false;
    let updatePayload: MockRow | null = null;

    const chain: Record<string, unknown> = {
      select: vi.fn(() => chain),
      insert: vi.fn((data: MockRow) => {
        if (table === "patients") {
          mockInsertedPatient = { id: "new-patient-uuid", ...data };
        }
        if (table === "clinic_members") {
          memberInserts.push(data);
        }
        if (table === "audit_logs") {
          auditLogs.push(data);
        }
        return chain;
      }),
      update: vi.fn((data: MockRow) => {
        isUpdate = true;
        updatePayload = data;
        return chain;
      }),
      delete: vi.fn(() => {
        if (table === "patients") {
          patientDeletes.push({ ...filters });
        }
        return chain;
      }),
      eq: vi.fn((col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      }),
      ilike: vi.fn((col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      }),
      is: vi.fn((col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      }),
      in: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      single: vi.fn(async () => {
        if (table === "patients") {
          return { data: mockInsertedPatient, error: null };
        }
        return { data: null, error: null };
      }),
      maybeSingle: vi.fn(async () => {
        if (table === "clinics") {
          return { data: mockClinicData, error: null };
        }
        if (table === "clinic_verifications") {
          return { data: mockVerificationData, error: null };
        }
        if (table === "clinic_reverifications") {
          return { data: mockClinicReverificationsData, error: null };
        }
        if (table === "patients") {
          if (isUpdate) {
            patientUpdates.push({ filters: { ...filters }, data: updatePayload ?? {} });
            if (!mockAtomicClaimSuccess) {
              return { data: null, error: null }; // Simulate concurrent race condition
            }
            return {
              data: {
                id: filters["id"] || "claimed-p-id",
                clinic_id: filters["clinic_id"] || clinicId,
                first_name: "Anita",
                last_name: "Sharma",
              },
              error: null,
            };
          }
          // If checking already linked patient by user_id
          if (filters["user_id"]) {
            return { data: mockAlreadyLinkedClinicPatient, error: null };
          }
          // If targeted by ID (metadata priority match)
          if (filters["id"]) {
            if (mockTargetPatient) {
              return { data: mockTargetPatient, error: null };
            }
            if (mockInsertedPatient && mockInsertedPatient!.id === filters["id"]) {
              return { data: mockInsertedPatient, error: null };
            }
            const found = mockUnlinkedPatients.find(p => p.id === filters["id"]);
            if (found) {
              return { data: found, error: null };
            }
          }
          return { data: mockExistingPatient, error: null };
        }
        if (table === "clinic_members") {
          return { data: mockExistingMember, error: null };
        }
        if (table === "profiles") {
          return { data: mockProfile, error: null };
        }
        return { data: null, error: null };
      }),
      then: (resolve: (val: unknown) => unknown) => {
        if (table === "patients") {
          let list = [...mockUnlinkedPatients];
          if (filters["email"]) {
            list = list.filter(p => p.email?.toLowerCase() === String(filters["email"]).toLowerCase());
          }
          if (filters["user_id"] === null) {
            list = list.filter(p => !p.user_id);
          }
          return resolve({ data: list, error: null });
        }
        if (table === "subscription_clinics") {
          return resolve({ data: mockSubscriptionClinicsData, error: null });
        }
        if (table === "verification_events") {
          return resolve({ data: mockVerificationEventsData, error: null });
        }
        return resolve({ data: [], error: null });
      },
    };
    return chain;
  },
  rpc: vi.fn(async () => {
    return { data: true, error: null };
  }),
  auth: {
    admin: {
      getUserById: vi.fn(async (userId: string) => {
        if (mockAuthUser && mockAuthUser.id === userId) {
          return { data: { user: mockAuthUser }, error: null };
        }
        return { data: { user: null }, error: new Error("User not found") };
      }),
      generateLink: vi.fn(async (params: MockRow) => {
        generateLinkCalls.push(params);
        if (mockGenerateLinkError) {
          return { data: null, error: mockGenerateLinkError };
        }
        return {
          data: {
            properties: {
              action_link: `https://test-project.supabase.co/auth/v1/verify?token=test-token-123&type=${params.type}&redirect_to=${encodeURIComponent(String(params.options?.["redirectTo"] || ""))}`,
              email_otp: "123456",
              hashed_token: "test-token-123",
              verification_type: params.type,
            },
            user: mockGenerateLinkUser || {
              id: "new-auth-user-id",
              email: params.email,
              user_metadata: params.options?.data || {},
              email_confirmed_at: mockUserAlreadyConfirmed ? "2026-10-01T00:00:00Z" : null,
            },
          },
          error: null,
        };
      }),
      updateUserById: vi.fn(async (userId: string, attributes: MockRow) => {
        updateUserCalls.push({ userId, attributes });
        return {
          data: {
            user: {
              id: userId,
              user_metadata: attributes.user_metadata,
            },
          },
          error: null,
        };
      }),
      inviteUserByEmail: vi.fn(async (email: string, options: MockRow) => {
        inviteCalls.push({ email, options });
        if (mockInviteError) {
          return { data: null, error: mockInviteError };
        }
        return { data: { user: { id: "new-auth-user-id", email } }, error: null };
      }),
    },
  },
};

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: mockDb,
}));

vi.mock("@/lib/gmail.server", () => ({
  getClinicGmailStatus: vi.fn(async (clinicId: string) => {
    return mockGmailStatus;
  }),
  sendPatientActivationEmail: vi.fn(async (params: MockRow) => {
    gmailSendCalls.push(params);
    if (!mockGmailStatus.connected) {
      throw new Error(
        mockGmailStatus.status === "REVOKED"
          ? "Clinic Gmail authorization has expired or been revoked. Please reconnect the clinic's Gmail account."
          : "Clinic Gmail account is not connected. Patient activation emails must be sent from your clinic's authorized Gmail address. Please connect your clinic's Gmail account in Settings."
      );
    }
    if (mockGmailSendError) {
      throw mockGmailSendError;
    }
    return { ok: true, messageId: "gmail-msg-uuid-999", senderEmail: "clinic@gmail.com" };
  }),
}));

// Dynamic import of the server module after mocking
const {
  getPublicClinicInfo,
  registerPatientSelf,
  resendPatientActivation,
  linkVerifiedPatientAccount,
  checkRateLimit,
  resetRateLimits,
} = await import("@/lib/patient-registration.server");

const clinicId = "550e8400-e29b-41d4-a716-446655440000";
const otherClinicId = "660f9511-f30c-42e5-b827-557766551111";
const patientUserId = "a1111111-b222-c333-d444-e55555555555";

const validRegistrationPayload: SelfRegistrationInput = {
  clinicId,
  first_name: "Anita",
  last_name: "Sharma",
  email: "ANITA.SHARMA@EXAMPLE.COM",
  phone: "+91 98765 43210",
  date_of_birth: "1990-05-15",
  gender: "Female",
  address: "123 Park Street, Kolkata",
  emergency_contact_name: "Rajesh Sharma",
  emergency_contact_phone: "+91 98765 00000",
  notes: "Follow-up consultation for seasonal allergies.",
  consent: true,
};

describe("Patient Self-Registration Schema & Validation", () => {
  it("accepts a valid patient registration payload and normalizes values", () => {
    const parsed = selfRegistrationSchema.parse(validRegistrationPayload);
    expect(parsed.first_name).toBe("Anita");
    expect(parsed.last_name).toBe("Sharma");
    expect(parsed.email).toBe("anita.sharma@example.com"); // normalized to lowercase
    expect(parsed.phone).toBe("+919876543210"); // stripped formatting
    expect(parsed.date_of_birth).toBe("1990-05-15");
    expect(parsed.consent).toBe(true);
  });

  it("requires first_name and email", () => {
    expect(() =>
      selfRegistrationSchema.parse({ ...validRegistrationPayload, first_name: "" })
    ).toThrow();

    expect(() =>
      selfRegistrationSchema.parse({ ...validRegistrationPayload, email: "" })
    ).toThrow();
  });

  it("rejects invalid email formats", () => {
    for (const badEmail of ["notanemail", "user@", "@domain.com", "user@.com"]) {
      expect(() =>
        selfRegistrationSchema.parse({ ...validRegistrationPayload, email: badEmail })
      ).toThrow();
    }
  });

  it("rejects invalid phone formats", () => {
    for (const badPhone of ["123", "abc", "phone12345", "12345678901234567890"]) {
      expect(() =>
        selfRegistrationSchema.parse({ ...validRegistrationPayload, phone: badPhone })
      ).toThrow();
    }
  });

  it("rejects future date of birth and impossible dates", () => {
    expect(() =>
      selfRegistrationSchema.parse({ ...validRegistrationPayload, date_of_birth: "2999-01-01" })
    ).toThrow();

    expect(() =>
      selfRegistrationSchema.parse({ ...validRegistrationPayload, date_of_birth: "2026-02-31" })
    ).toThrow();
  });

  it("strictly requires patient consent", () => {
    expect(() =>
      selfRegistrationSchema.parse({ ...validRegistrationPayload, consent: false })
    ).toThrow();
  });

  it("validates resend activation schema", () => {
    const parsed = resendActivationSchema.parse({
      clinicId,
      email: " PATIENT@EXAMPLE.COM ",
    });
    expect(parsed.email).toBe("patient@example.com");
    expect(parsed.clinicId).toBe(clinicId);
  });
});

describe("QR Code Workflow & Legacy URL Compatibility", () => {
  it("generates QR destination pointing to the public clinic registration page", () => {
    const url = createPatientRegistrationUrl("https://app.careflow.ai", clinicId);
    expect(url).toBe(`https://app.careflow.ai/register?clinic=${clinicId}`);
  });

  it("validates the new canonical public registration URL", () => {
    const canonical = `https://app.careflow.ai/register?clinic=${clinicId}`;
    const result = validatePatientRegistrationPayload(canonical);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.clinicId).toBe(clinicId);
      expect(result.registrationUrl).toBe(canonical);
    }
  });

  it("validates legacy QR codes pointing to /clinic/patients/new for seamless backward compatibility", () => {
    const legacy = `https://app.careflow.ai/clinic/patients/new?clinic=${clinicId}`;
    const result = validatePatientRegistrationPayload(legacy);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.clinicId).toBe(clinicId);
      expect(result.registrationUrl).toBe(legacy);
    }
  });

  it("prevents clinic mismatch when expected clinic is provided", () => {
    const canonical = `https://app.careflow.ai/register?clinic=${clinicId}`;
    const result = validatePatientRegistrationPayload(canonical, otherClinicId);
    expect(result.success).toBe(false);
  });
});

describe("Server-Side Clinic Identification & Operational Security (Regression Suite)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    mockClinicData = {
      id: clinicId,
      name: "Apollo City Clinic",
      display_name: "Apollo City Clinic - Main Branch",
      address: "100 Medical Road",
      city: "Kolkata",
      phone: "+91 33 2222 3333",
      status: "ACTIVE",
    };
    mockVerificationData = { status: "APPROVED" };
    mockSubscriptionClinicsData = [
      { subscription: { status: "ACTIVE", trial_end_date: null } },
    ];
    mockVerificationEventsData = [{ event_type: "APPROVED", created_at: "2026-10-29T00:00:00Z" }];
    mockClinicReverificationsData = null;
  });

  it("rejects non-UUID clinic IDs", async () => {
    await expect(getPublicClinicInfo("invalid-id")).rejects.toThrow("Invalid clinic identifier");
  });

  it("rejects non-existent clinics", async () => {
    mockClinicData = null;
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("Clinic not found");
  });

  it("rejects inactive clinics", async () => {
    mockClinicData!.status = "INACTIVE";
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("unavailable");
  });

  it("rejects unverified clinics (e.g. DRAFT)", async () => {
    mockVerificationData = { status: "DRAFT" };
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("unavailable");
  });

  it("rejects clinics without active subscription or trial", async () => {
    mockSubscriptionClinicsData = [];
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("unavailable");
  });

  it("rejects clinics with expired trial", async () => {
    mockSubscriptionClinicsData = [
      {
        subscription: {
          status: "TRIAL_ACTIVE",
          trial_end_date: "2020-01-01T00:00:00Z", // expired
        },
      },
    ];
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("unavailable");
  });

  it("rejects suspended clinics via verification events", async () => {
    mockVerificationEventsData = [{ event_type: "SUSPENDED", created_at: "2026-10-30T00:00:00Z" }];
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("unavailable");
  });

  it("rejects revoked clinics via verification events", async () => {
    mockVerificationEventsData = [{ event_type: "REVOKED_AFTER_APPROVAL", created_at: "2026-10-30T00:00:00Z" }];
    await expect(getPublicClinicInfo(clinicId)).rejects.toThrow("unavailable");
  });

  it("allows operational clinics during responded reverification review", async () => {
    mockVerificationData = { status: "PENDING_REVIEW" };
    mockClinicReverificationsData = { status: "RESPONDED" };

    const info = await getPublicClinicInfo(clinicId);
    expect(info.clinicId).toBe(clinicId);
    expect(info.name).toBe("Apollo City Clinic");
  });

  it("returns strictly public clinic info for an eligible operational clinic without leaking private details", async () => {
    const info = await getPublicClinicInfo(clinicId);
    expect(info).toEqual({
      clinicId,
      name: "Apollo City Clinic",
      displayName: "Apollo City Clinic - Main Branch",
      address: "100 Medical Road",
      city: "Kolkata",
      phone: "+91 33 2222 3333",
    });
    // Ensure no sensitive or private clinic metadata
    expect((info as unknown as MockRow)["registration_number"]).toBeUndefined();
    expect((info as unknown as MockRow)["owner_user_id"]).toBeUndefined();
    expect((info as unknown as MockRow)["subscription"]).toBeUndefined();
  });
});

describe("Patient Self-Registration Execution & Invitation Consistency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    mockClinicData = {
      id: clinicId,
      name: "Apollo City Clinic",
      display_name: "Apollo City Clinic",
      address: "100 Medical Road",
      city: "Kolkata",
      phone: "+91 33 2222 3333",
      status: "ACTIVE",
    };
    mockVerificationData = { status: "APPROVED" };
    mockSubscriptionClinicsData = [
      { subscription: { status: "ACTIVE", trial_end_date: null } },
    ];
    mockVerificationEventsData = [{ event_type: "APPROVED", created_at: "2026-10-29T00:00:00Z" }];
    mockClinicReverificationsData = null;
    mockExistingPatient = null;
    mockInsertedPatient = null;
    mockInviteError = null;
    mockGenerateLinkError = null;
    mockGenerateLinkUser = null;
    mockUserAlreadyConfirmed = false;
    mockGmailStatus = { connected: true, status: "CONNECTED", senderEmail: "clinic@gmail.com" };
    mockGmailSendError = null;
    inviteCalls = [];
    generateLinkCalls = [];
    updateUserCalls = [];
    gmailSendCalls = [];
    patientDeletes.length = 0;
  });

  it("creates an unlinked patient record, generates Supabase action link, and dispatches activation email via clinic Gmail account", async () => {
    const origin = "https://careflow.ai";
    const res = await registerPatientSelf(origin, validRegistrationPayload);

    expect(res.status).toBe("CREATED_INVITED");
    if (res.status === "CREATED_INVITED") {
      expect(res.email).toBe("anita.sharma@example.com");
      expect(res.patientNumber).toMatch(/^P-\d+/);
    }

    // Verify patient was inserted with user_id = null
    expect(mockInsertedPatient).not.toBeNull();
    expect(mockInsertedPatient!.clinic_id).toBe(clinicId);
    expect(mockInsertedPatient!.user_id).toBeNull();
    expect(mockInsertedPatient!.first_name).toBe("Anita");
    expect(mockInsertedPatient!.last_name).toBe("Sharma");
    expect(mockInsertedPatient!.email).toBe("anita.sharma@example.com");
    expect(mockInsertedPatient!.status).toBe("ACTIVE");

    // Verify Supabase generateLink was called with specific registration metadata binding
    expect(generateLinkCalls).toHaveLength(1);
    expect(generateLinkCalls[0]!.email).toBe("anita.sharma@example.com");
    expect(generateLinkCalls[0]!.options!["redirectTo"]).toBe("https://careflow.ai/reset-password");
    expect(generateLinkCalls[0]!.options!.data!.display_name).toBe("Anita Sharma");
    expect(generateLinkCalls[0]!.options!.data!.registration_patient_id).toBe("new-patient-uuid");
    expect(generateLinkCalls[0]!.options!.data!.registration_clinic_id).toBe(clinicId);

    // Verify Gmail API was used to deliver the email
    expect(gmailSendCalls).toHaveLength(1);
    expect(gmailSendCalls[0]!.recipientEmail).toBe("anita.sharma@example.com");
    expect(gmailSendCalls[0]!.clinicId).toBe(clinicId);
    expect(gmailSendCalls[0]!.clinicName).toBe("Apollo City Clinic");
    expect(gmailSendCalls[0]!.actionLink).toContain("https://test-project.supabase.co/auth/v1/verify");
  });

  it("prevents duplicate registration when email is already registered and linked", async () => {
    mockExistingPatient = {
      id: "existing-p-1",
      clinic_id: clinicId,
      user_id: patientUserId,
      patient_number: "P-1001",
      email: "anita.sharma@example.com",
      status: "ACTIVE",
    };

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);
    expect(res.status).toBe("EXISTS_LINKED");
    expect(res.message).toContain("already registered at this clinic");
    expect(generateLinkCalls).toHaveLength(0);
    expect(gmailSendCalls).toHaveLength(0);
  });

  it("detects existing registration pending email activation", async () => {
    mockExistingPatient = {
      id: "existing-p-2",
      clinic_id: clinicId,
      user_id: null, // pending activation
      patient_number: "P-1002",
      email: "anita.sharma@example.com",
      status: "ACTIVE",
    };

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);
    expect(res.status).toBe("EXISTS_PENDING");
    expect(res.message).toContain("pending activation");
    expect(generateLinkCalls).toHaveLength(0);
    expect(gmailSendCalls).toHaveLength(0);
  });

  it("handles existing Supabase Auth users safely without creating duplicate auth accounts", async () => {
    mockGenerateLinkError = { status: 422, message: "A user with this email address has already been registered" };

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);
    expect(res.status).toBe("CREATED_EXISTING_USER");
    expect(res.message).toContain("already have an existing CAREFLOW account");

    // Patient record was created and preserved, unlinked until authenticated login
    expect(mockInsertedPatient).not.toBeNull();
    expect(mockInsertedPatient!.user_id).toBeNull();
    expect(patientDeletes).toHaveLength(0);
  });

  it("handles existing confirmed user by updating metadata and directing to sign in", async () => {
    mockUserAlreadyConfirmed = true;

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);
    expect(res.status).toBe("CREATED_EXISTING_USER");
    expect(res.message).toContain("already have an existing CAREFLOW account");

    expect(updateUserCalls).toHaveLength(1);
    expect(updateUserCalls[0]!.attributes!.user_metadata!.registration_patient_id).toBe("new-patient-uuid");
    expect(updateUserCalls[0]!.attributes!.user_metadata!.registration_clinic_id).toBe(clinicId);
  });

  it("retains inserted patient record and returns CREATED_INVITE_PENDING when activation link generation fails", async () => {
    mockGenerateLinkError = new Error("Supabase Auth API internal error");

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);

    // Record is NOT deleted, preserving audit log integrity
    expect(res.status).toBe("CREATED_INVITE_PENDING");
    expect(res.message).toContain("Resend email activation link");
    expect(mockInsertedPatient).not.toBeNull();
    expect(mockInsertedPatient!.user_id).toBeNull();
    expect(patientDeletes).toHaveLength(0);
    expect(gmailSendCalls).toHaveLength(0);
  });

  it("retains inserted patient record and returns CREATED_INVITE_PENDING when clinic Gmail send fails", async () => {
    mockGmailSendError = new Error("Gmail sending quota exceeded for this account. Please try again later.");

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);

    // Record is NOT deleted, preserving audit log integrity
    expect(res.status).toBe("CREATED_INVITE_PENDING");
    expect(res.message).toContain("Gmail sending quota exceeded");
    expect(mockInsertedPatient).not.toBeNull();
    expect(mockInsertedPatient!.user_id).toBeNull();
    expect(patientDeletes).toHaveLength(0);
  });

  it("retains inserted patient record and returns CREATED_INVITE_PENDING when clinic Gmail is disconnected", async () => {
    mockGmailStatus = { connected: false, status: "NOT_CONNECTED" };

    const res = await registerPatientSelf("https://careflow.ai", validRegistrationPayload);

    expect(res.status).toBe("CREATED_INVITE_PENDING");
    expect(res.message).toContain("Clinic Gmail account is not connected");
    expect(mockInsertedPatient).not.toBeNull();
    expect(mockInsertedPatient!.user_id).toBeNull();
  });
});

describe("Resend Patient Activation & Anti-Enumeration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    mockClinicData = {
      id: clinicId,
      name: "Apollo City Clinic",
      display_name: "Apollo City Clinic",
      address: "100 Medical Road",
      city: "Kolkata",
      phone: "+91 33 2222 3333",
      status: "ACTIVE",
    };
    mockVerificationData = { status: "APPROVED" };
    mockSubscriptionClinicsData = [
      { subscription: { status: "ACTIVE", trial_end_date: null } },
    ];
    mockVerificationEventsData = [{ event_type: "APPROVED", created_at: "2026-10-29T00:00:00Z" }];
    mockClinicReverificationsData = null;
    mockExistingPatient = null;
    mockGenerateLinkError = null;
    mockGmailStatus = { connected: true, status: "CONNECTED", senderEmail: "clinic@gmail.com" };
    mockGmailSendError = null;
    inviteCalls = [];
    generateLinkCalls = [];
    updateUserCalls = [];
    gmailSendCalls = [];
  });

  it("resends invite email for an unactivated patient via clinic Gmail and returns truthful requested status", async () => {
    mockExistingPatient = {
      id: "p-unlinked",
      clinic_id: clinicId,
      user_id: null,
      first_name: "Anita",
      last_name: "Sharma",
    };

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "anita.sharma@example.com",
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("REQUESTED");
    expect(res.message).toContain("If an unactivated patient registration exists");
    expect(generateLinkCalls).toHaveLength(1);
    expect(generateLinkCalls[0]!.email).toBe("anita.sharma@example.com");
    expect(gmailSendCalls).toHaveLength(1);
    expect(gmailSendCalls[0]!.recipientEmail).toBe("anita.sharma@example.com");
  });

  it("returns truthful error when clinic Gmail is disconnected", async () => {
    mockGmailStatus = { connected: false, status: "NOT_CONNECTED" };

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "anita.sharma@example.com",
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("FAILED");
    expect(res.message).toContain("Clinic email delivery is currently not connected");
    expect(generateLinkCalls).toHaveLength(0);
    expect(gmailSendCalls).toHaveLength(0);
  });

  it("returns actionable error message when clinic Gmail authorization is revoked", async () => {
    mockGmailStatus = { connected: false, status: "REVOKED" };

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "anita.sharma@example.com",
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("FAILED");
    expect(res.message).toContain("Clinic Gmail authorization has expired or been revoked");
    expect(generateLinkCalls).toHaveLength(0);
    expect(gmailSendCalls).toHaveLength(0);
  });

  it("returns truthful error when link generation fails with rate limit", async () => {
    mockExistingPatient = {
      id: "p-unlinked",
      clinic_id: clinicId,
      user_id: null,
      first_name: "Anita",
      last_name: "Sharma",
    };
    mockGenerateLinkError = {
      status: 429,
      message: "rate limit exceeded",
    };

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "anita.sharma@example.com",
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("RATE_LIMITED");
    expect(res.message).toContain("rate limit has been reached");
  });

  it("guides user to sign in when resending to an already registered confirmed Auth user", async () => {
    mockExistingPatient = {
      id: "p-unlinked",
      clinic_id: clinicId,
      user_id: null,
      first_name: "Anita",
      last_name: "Sharma",
    };
    mockGenerateLinkError = {
      status: 422,
      message: "User already registered",
    };

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "anita.sharma@example.com",
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("REQUESTED");
    expect(res.message).toContain("An active account already exists for this email address");
  });

  it("returns truthful error when Gmail API fails to deliver", async () => {
    mockExistingPatient = {
      id: "p-unlinked",
      clinic_id: clinicId,
      user_id: null,
      first_name: "Anita",
      last_name: "Sharma",
    };
    mockGmailSendError = new Error("Gmail API delivery failed (500): Backend Error");

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "anita.sharma@example.com",
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("FAILED");
    expect(res.message).toContain("Gmail API delivery failed");
  });

  it("returns anti-enumeration message when email does not exist", async () => {
    mockExistingPatient = null;

    const res = await resendPatientActivation("https://careflow.ai", {
      clinicId,
      email: "nonexistent@example.com",
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("REQUESTED");
    expect(res.message).toContain("If an unactivated patient registration exists");
    expect(generateLinkCalls).toHaveLength(0);
    expect(gmailSendCalls).toHaveLength(0);
  });
});

describe("Rate Limiting Hardening & Abuse Protection", () => {
  beforeEach(() => {
    resetRateLimits();
  });

  it("enforces sliding-window rate limit threshold and throws generic message", () => {
    const key = "test-rate-limit-key";
    // 3 attempts allowed
    checkRateLimit(key, 3, 60000);
    checkRateLimit(key, 3, 60000);
    checkRateLimit(key, 3, 60000);

    expect(() => checkRateLimit(key, 3, 60000)).toThrow(
      "Too many attempts. Please wait a few minutes before trying again."
    );
  });

  it("prunes expired keys when store exceeds threshold", () => {
    const oldNow = Date.now();
    // Simulate filling map with expired entries
    for (let i = 0; i < 550; i++) {
      checkRateLimit(`dummy-key-${i}`, 1, 10);
    }
    // Advance time past expiration
    vi.spyOn(Date, "now").mockReturnValue(oldNow + 100);
    // Trigger check which activates pruneRateLimitStore()
    checkRateLimit("fresh-key", 5, 60000);
    vi.restoreAllMocks();
  });

  it("enforces IP-based rate limiting on registration", async () => {
    mockClinicData = { id: clinicId, name: "Apollo", display_name: "Apollo", status: "ACTIVE" };

    const clientIp = "192.168.1.100";
    // Exhaust IP rate limit (20)
    for (let i = 0; i < 20; i++) {
      checkRateLimit(`ip:reg:${clientIp}`, 20, 15 * 60 * 1000);
    }

    await expect(
      registerPatientSelf("https://careflow.ai", validRegistrationPayload, clientIp)
    ).rejects.toThrow("Too many attempts");
  });
});

describe("Verified Patient Account Linking & Tenant Isolation (Harden Review)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    patientUpdates.length = 0;
    memberInserts.length = 0;
    auditLogs.length = 0;
    mockTargetPatient = null;
    mockAlreadyLinkedClinicPatient = null;
    mockAtomicClaimSuccess = true;
    mockProfile = { display_name: null };
  });

  it("rejects unverified users whose email is not confirmed in Supabase Auth", async () => {
    mockAuthUser = {
      id: patientUserId,
      email: "anita.sharma@example.com",
      email_confirmed_at: null, // UNVERIFIED!
      confirmed_at: null,
    };

    const result = await linkVerifiedPatientAccount(patientUserId, "anita.sharma@example.com");
    expect(result.linkedCount).toBe(0);
    expect(patientUpdates).toHaveLength(0);
    expect(memberInserts).toHaveLength(0);
  });

  it("does not trust client-supplied email; strictly uses verified email from Auth", async () => {
    mockAuthUser = {
      id: patientUserId,
      email: "trusted.auth.email@example.com",
      email_confirmed_at: "2026-10-29T10:00:00Z",
    };

    mockUnlinkedPatients = [
      {
        id: "p-wrong",
        clinic_id: clinicId,
        first_name: "Attacker",
        last_name: "Target",
        email: "spoofed.victim@example.com",
      },
    ];

    // Client maliciously passes spoofed victim email
    const result = await linkVerifiedPatientAccount(patientUserId, "spoofed.victim@example.com");
    // Should NOT link p-wrong because Auth user's email is trusted.auth.email@example.com
    expect(result.linkedCount).toBe(0);
    expect(patientUpdates).toHaveLength(0);
  });

  it("links the specific registration record stored in Auth metadata", async () => {
    mockAuthUser = {
      id: patientUserId,
      email: "anita.sharma@example.com",
      email_confirmed_at: "2026-10-29T10:00:00Z",
      user_metadata: {
        registration_patient_id: "patient-exact-meta-id",
        registration_clinic_id: clinicId,
      },
    };

    mockTargetPatient = {
      id: "patient-exact-meta-id",
      clinic_id: clinicId,
      first_name: "Anita",
      last_name: "Sharma",
      email: "anita.sharma@example.com",
      user_id: null,
    };

    const result = await linkVerifiedPatientAccount(patientUserId);
    expect(result.linkedCount).toBe(1);

    expect(patientUpdates).toHaveLength(1);
    expect(patientUpdates[0]!.data!.user_id).toBe(patientUserId);
    expect(memberInserts).toHaveLength(1);
    expect(memberInserts[0]).toEqual({
      clinic_id: clinicId,
      user_id: patientUserId,
      role: "PATIENT",
      status: "ACTIVE",
      joined_at: expect.any(String),
    });

    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]!.action).toBe("PATIENT_LINKED");
    expect(auditLogs[0]!.metadata).toEqual({ method: "SELF_REGISTRATION_VERIFIED" });
  });

  it("prevents claiming another patient's record if email does not match Auth", async () => {
    mockAuthUser = {
      id: patientUserId,
      email: "malicious.user@example.com",
      email_confirmed_at: "2026-10-29T10:00:00Z",
      user_metadata: {
        registration_patient_id: "victim-patient-id",
        registration_clinic_id: clinicId,
      },
    };

    mockTargetPatient = {
      id: "victim-patient-id",
      clinic_id: clinicId,
      first_name: "Victim",
      last_name: "Patient",
      email: "real.victim@example.com", // Mismatch with malicious.user!
      user_id: null,
    };

    const result = await linkVerifiedPatientAccount(patientUserId);
    expect(result.linkedCount).toBe(0);
    expect(patientUpdates).toHaveLength(0);
  });

  it("prevents linking multiple patient records in the same clinic to one user", async () => {
    mockAuthUser = {
      id: patientUserId,
      email: "anita.sharma@example.com",
      email_confirmed_at: "2026-10-29T10:00:00Z",
    };

    // Simulate that this user already has a linked patient record in this clinic!
    mockAlreadyLinkedClinicPatient = { id: "already-linked-patient-id" };

    mockUnlinkedPatients = [
      {
        id: "duplicate-patient-in-same-clinic",
        clinic_id: clinicId,
        first_name: "Anita",
        last_name: "Sharma",
        email: "anita.sharma@example.com",
      },
    ];

    const result = await linkVerifiedPatientAccount(patientUserId);
    expect(result.linkedCount).toBe(0);
    expect(patientUpdates).toHaveLength(0);
  });

  it("handles concurrent atomic claims safely without duplicate links", async () => {
    mockAuthUser = {
      id: patientUserId,
      email: "anita.sharma@example.com",
      email_confirmed_at: "2026-10-29T10:00:00Z",
      user_metadata: {
        registration_patient_id: "target-id",
        registration_clinic_id: clinicId,
      },
    };

    mockTargetPatient = {
      id: "target-id",
      clinic_id: clinicId,
      first_name: "Anita",
      last_name: "Sharma",
      email: "anita.sharma@example.com",
      user_id: null,
    };

    // Simulate that another request won the race condition and claimed user_id IS NULL first
    mockAtomicClaimSuccess = false;

    const result = await linkVerifiedPatientAccount(patientUserId);
    expect(result.linkedCount).toBe(0);
    expect(memberInserts).toHaveLength(0);
  });
});
