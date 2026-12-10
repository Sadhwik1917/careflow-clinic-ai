import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  TEAM_PAGE_SIZE,
  doctorFieldsSchema,
  doctorOnboardingSchema,
  doctorSearchExpression,
  maskEmail,
  staffOnboardingSchema,
  teamSearchTerm,
  type DoctorFilters,
  type DoctorOnboardingInput,
  type StaffFilters,
  type StaffOnboardingInput,
} from "./team";

type Client = SupabaseClient<Database>;
type DynamicRpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message: string } | null }>;
};
const denied = () => new Error("Team management is unavailable for this clinic.");

export function isFunctionMissingError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    message.includes("does not exist") ||
    message.includes("schema cache") ||
    message.includes("could not find the function")
  );
}

/** Every request verifies an active OWNER membership and an operational clinic before any data access. */
export async function assertTeamOwner(db: Client, userId: string, clinicId: string) {
  const [p, m, op] = await Promise.all([
    db.from("profiles").select("platform_role,status").eq("id", userId).maybeSingle(),
    db.from("clinic_members").select("role,status").eq("user_id", userId).eq("clinic_id", clinicId).maybeSingle(),
    db.rpc("clinic_is_operational", { p_clinic: clinicId }),
  ]);
  if (p.error || m.error || op.error || p.data?.status !== "ACTIVE" || p.data.platform_role !== "USER" || m.data?.role !== "OWNER" || m.data.status !== "ACTIVE" || op.data !== true) throw denied();
}

/** Asserts caller is an active DOCTOR of the specified operational clinic. */
export async function assertTeamDoctor(db: Client, userId: string, clinicId: string) {
  const [p, m, op] = await Promise.all([
    db.from("profiles").select("platform_role,status").eq("id", userId).maybeSingle(),
    db.from("clinic_members").select("role,status").eq("user_id", userId).eq("clinic_id", clinicId).maybeSingle(),
    db.rpc("clinic_is_operational", { p_clinic: clinicId }),
  ]);
  if (p.error || m.error || op.error || p.data?.status !== "ACTIVE" || p.data.platform_role !== "USER" || m.data?.role !== "DOCTOR" || m.data.status !== "ACTIVE" || op.data !== true) {
    throw new Error("Doctor workspace is unavailable for this clinic.");
  }
}

/** Asserts caller is an active STAFF member of the specified operational clinic. */
export async function assertTeamStaff(db: Client, userId: string, clinicId: string) {
  const [p, m, op] = await Promise.all([
    db.from("profiles").select("platform_role,status").eq("id", userId).maybeSingle(),
    db.from("clinic_members").select("role,status").eq("user_id", userId).eq("clinic_id", clinicId).maybeSingle(),
    db.rpc("clinic_is_operational", { p_clinic: clinicId }),
  ]);
  if (p.error || m.error || op.error || p.data?.status !== "ACTIVE" || p.data.platform_role !== "USER" || m.data?.role !== "STAFF" || m.data.status !== "ACTIVE" || op.data !== true) {
    throw new Error("Staff workspace is unavailable for this clinic.");
  }
}

/** Asserts caller is either an active OWNER, or an active DOCTOR accessing/modifying their own doctor profile. */
export async function assertDoctorOrOwner(db: Client, userId: string, clinicId: string, doctorId: string) {
  const [p, m, op] = await Promise.all([
    db.from("profiles").select("platform_role,status").eq("id", userId).maybeSingle(),
    db.from("clinic_members").select("role,status").eq("user_id", userId).eq("clinic_id", clinicId).maybeSingle(),
    db.rpc("clinic_is_operational", { p_clinic: clinicId }),
  ]);
  if (p.error || m.error || op.error || p.data?.status !== "ACTIVE" || p.data.platform_role !== "USER" || m.data?.status !== "ACTIVE" || op.data !== true) {
    throw denied();
  }
  if (m.data.role === "OWNER") {
    return;
  }
  if (m.data.role === "DOCTOR") {
    const { data: doc, error: docError } = await db
      .from("doctor_profiles")
      .select("id, user_id")
      .eq("clinic_id", clinicId)
      .eq("id", doctorId)
      .maybeSingle();
    if (docError || !doc || doc.user_id !== userId) {
      throw denied();
    }
    return;
  }
  throw denied();
}


/**
 * Resolves display names for doctors and staff members of a clinic.
 * Uses the trusted clinic_member_names RPC first, and seamlessly falls back to
 * profile lookup if the RPC fails, is missing, or returns null/empty names.
 * Ensures strict clinic isolation by only fetching profiles for user_ids linked
 * to this clinic in clinic_members or doctor_profiles.
 */
export async function resolveClinicMemberNameMap(
  db: Client,
  clinicId: string,
  targetUserIds?: string[]
): Promise<Map<string, string>> {
  const nameMap = new Map<string, string>();

  // 1. Try public RPC first
  try {
    const { data, error } = await db.rpc("clinic_member_names", { p_clinic: clinicId });
    if (!error && Array.isArray(data)) {
      for (const row of data) {
        if (row && row.user_id && typeof row.display_name === "string" && row.display_name.trim()) {
          nameMap.set(row.user_id, row.display_name.trim());
        }
      }
    }
  } catch {
    // Non-owner callers or environments where RPC fails will fall back below
  }

  // 2. Identify missing user IDs strictly within this clinic
  let missingUserIds: string[] = [];
  let privilegedDb: Client = db;
  if (process.env["SUPABASE_SERVICE_ROLE_KEY"] && process.env["SUPABASE_URL"]) {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      privilegedDb = supabaseAdmin as unknown as Client;
    } catch {
      // Keep caller db client in testing/mock environments
    }
  }

  if (targetUserIds && targetUserIds.length > 0) {
    missingUserIds = targetUserIds.filter(id => Boolean(id) && !nameMap.get(id));
  } else if (nameMap.size === 0) {
    // Only discover clinic users if RPC returned nothing or failed completely
    try {
      const [membersRes, doctorsRes] = await Promise.all([
        privilegedDb.from("clinic_members").select("user_id").eq("clinic_id", clinicId),
        privilegedDb.from("doctor_profiles").select("user_id").eq("clinic_id", clinicId),
      ]);
      const allClinicUserIds = new Set<string>();
      (membersRes.data ?? []).forEach((m: { user_id?: string | null }) => m?.user_id && allClinicUserIds.add(m.user_id));
      (doctorsRes.data ?? []).forEach((d: { user_id?: string | null }) => d?.user_id && allClinicUserIds.add(d.user_id));
      missingUserIds = [...allClinicUserIds].filter(id => !nameMap.get(id));
    } catch {
      // Fallback
    }
  }

  if (missingUserIds.length === 0) {
    return nameMap;
  }

  // 3. Query profiles for missing user IDs using privilegedDb
  try {
    const { data: profiles, error: profError } = await privilegedDb
      .from("profiles")
      .select("id, display_name")
      .in("id", missingUserIds);

    if (!profError && Array.isArray(profiles)) {
      for (const p of profiles) {
        if (p?.id && typeof p.display_name === "string" && p.display_name.trim()) {
          nameMap.set(p.id, p.display_name.trim());
        }
      }
    }
  } catch {
    // Ignore error
  }

  // 4. For any users still missing a display_name, check auth metadata and self-heal
  const stillMissing = missingUserIds.filter(id => !nameMap.get(id));
  const authAdmin = (
    privilegedDb as {
      auth?: {
        admin?: {
          getUserById?: (id: string) => Promise<{
            data?: { user?: { user_metadata?: { display_name?: string; full_name?: string; name?: string }; email?: string | null } | null };
          }>;
        };
      };
    }
  ).auth?.admin;
  if (stillMissing.length > 0 && typeof authAdmin?.getUserById === "function") {
    try {
      for (const uid of stillMissing) {
        const { data: authUser } = await authAdmin.getUserById(uid);
        const meta = authUser?.user?.user_metadata || {};
        const metaName = meta.display_name || meta.full_name || meta.name;
        if (typeof metaName === "string" && metaName.trim()) {
          const cleanName = metaName.trim();
          nameMap.set(uid, cleanName);
          // Self-heal: persist name to profiles so future lookups are instant
          void privilegedDb.from("profiles").update({ display_name: cleanName }).eq("id", uid);
        }
      }
    } catch {
      // Ignore auth admin errors
    }
  }

  return nameMap;
}

/** Display names resolved for clinic members; everything else stays on the caller's RLS client. */
export async function readNameMap(db: Client, clinicId: string): Promise<Map<string, string>> {
  return resolveClinicMemberNameMap(db, clinicId);
}

const matchingIds = (names: Map<string, string | null>, term: string) =>
  [...names].filter(([, n]) => n?.toLowerCase().includes(term.toLowerCase())).map(([id]) => id);

export async function readDoctors(db: Client, clinicId: string, filters: DoctorFilters) {
  const names = await readNameMap(db, clinicId);
  let q = db.from("doctor_profiles").select("*", { count: "exact" }).eq("clinic_id", clinicId);
  if (filters.status !== "ALL") q = q.eq("status", filters.status);
  const term = teamSearchTerm(filters.search);
  if (term) {
    const ids = matchingIds(names, term);
    q = q.or(`${doctorSearchExpression(term)}${ids.length ? `,user_id.in.(${ids.join(",")})` : ""}`);
  }
  const { data, count, error } = await q.order("created_at", { ascending: false }).order("id").range(filters.page * TEAM_PAGE_SIZE, (filters.page + 1) * TEAM_PAGE_SIZE - 1);
  if (error) throw new Error("Doctors couldn't load. Please try again.");

  // Secondary pass: if any returned doctor is still missing from names map, resolve them explicitly
  const returnedUserIds = (data ?? []).map((d: { user_id?: string | null }) => d.user_id).filter((id): id is string => Boolean(id));
  const missingInMap = returnedUserIds.filter(id => !names.get(id));
  if (missingInMap.length > 0) {
    const additionalNames = await resolveClinicMemberNameMap(db, clinicId, missingInMap);
    for (const [uid, name] of additionalNames) {
      names.set(uid, name);
    }
  }

  return { rows: (data ?? []).map(d => ({ ...d, display_name: names.get(d.user_id) ?? null })), count: count ?? 0 };
}

export async function readDoctor(db: Client, clinicId: string, doctorId: string) {
  const { data, error } = await db.from("doctor_profiles").select("*").eq("clinic_id", clinicId).eq("id", doctorId).maybeSingle();
  if (error) throw new Error("Doctor couldn't load. Please try again.");
  if (!data) return null;
  const names = await resolveClinicMemberNameMap(db, clinicId, [data.user_id]);
  return { ...data, display_name: names.get(data.user_id) ?? null };
}

type DoctorUpdate = Database["public"]["Tables"]["doctor_profiles"]["Update"];

export async function editDoctor(db: Client, clinicId: string, doctorId: string, updatedAt: string, input: unknown, callerUserId?: string) {
  const parsed = doctorFieldsSchema.parse(input);
  const fields: DoctorUpdate = Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== undefined));
  const { data, error } = await db.from("doctor_profiles").update(fields).eq("clinic_id", clinicId).eq("id", doctorId).eq("updated_at", updatedAt).select("*").maybeSingle();
  if (error) throw new Error("Doctor changes weren't saved. Please try again.");
  if (!data) throw new Error("This doctor profile changed or is no longer available. Reload the profile before editing.");
  if (callerUserId) {
    await db.from("audit_logs").insert({
      clinic_id: clinicId,
      user_id: callerUserId,
      action: "DOCTOR_PROFILE_UPDATED",
      entity_type: "DOCTOR_PROFILE",
      entity_id: doctorId,
      metadata: { changed_fields: Object.keys(fields) },
    });
  }
  return data;
}

export async function readStaff(db: Client, clinicId: string, filters: StaffFilters) {
  const names = await readNameMap(db, clinicId);
  const term = teamSearchTerm(filters.search);
  const ids = term ? matchingIds(names, term) : [];
  if (term && !ids.length) return { rows: [], count: 0 };
  let q = db.from("clinic_members").select("*", { count: "exact" }).eq("clinic_id", clinicId).eq("role", "STAFF");
  if (filters.status !== "ALL") q = q.eq("status", filters.status);
  if (term) q = q.in("user_id", ids);
  const { data, count, error } = await q.order("created_at", { ascending: false }).order("id").range(filters.page * TEAM_PAGE_SIZE, (filters.page + 1) * TEAM_PAGE_SIZE - 1);
  if (error) throw new Error("Staff couldn't load. Please try again.");

  // Secondary pass: if any returned staff member is still missing from names map, resolve them explicitly
  const returnedUserIds = (data ?? []).map((m: { user_id?: string | null }) => m.user_id).filter((id): id is string => Boolean(id));
  const missingInMap = returnedUserIds.filter(id => !names.get(id));
  if (missingInMap.length > 0) {
    const additionalNames = await resolveClinicMemberNameMap(db, clinicId, missingInMap);
    for (const [uid, name] of additionalNames) {
      names.set(uid, name);
    }
  }

  return { rows: (data ?? []).map(m => ({ ...m, display_name: names.get(m.user_id) ?? null })), count: count ?? 0 };
}

export async function readInvitations(db: Client, clinicId: string) {
  const { data, error } = await db.from("clinic_invitations").select("*").eq("clinic_id", clinicId).order("created_at", { ascending: false }).limit(50);
  if (error) throw new Error("Invitations couldn't load. Please try again.");
  return data ?? [];
}

async function isClinicOperationalForTeamFallback(db: Client, clinicId: string): Promise<boolean> {
  const [clinicRes, verifRes] = await Promise.all([
    db.from("clinics").select("status").eq("id", clinicId).maybeSingle(),
    db.from("clinic_verifications").select("status").eq("clinic_id", clinicId).maybeSingle(),
  ]);

  const clinicStatus = clinicRes.data?.status;
  if (clinicStatus === "INACTIVE" || clinicStatus === "SUSPENDED") {
    return false;
  }

  // If the client can read verification/subscription state directly (e.g., supabaseAdmin),
  // compute exact private.clinic_is_operational semantics without relying on public.clinic_is_operational,
  // which is revoked from service_role/anon and requires pre-existing clinic membership.
  if (typeof clinicStatus === "string" && verifRes.data !== null && verifRes.data !== undefined) {
    if (clinicStatus !== "ACTIVE") return false;

    const verifStatus = verifRes.data.status;
    let isVerified = verifStatus === "APPROVED";
    if (!isVerified && verifStatus === "PENDING_REVIEW") {
      const { data: rev } = await db
        .from("clinic_reverifications")
        .select("status")
        .eq("clinic_id", clinicId)
        .eq("status", "RESPONDED")
        .maybeSingle();
      if (rev) isVerified = true;
    }
    if (!isVerified) return false;

    const [subRes, eventsRes] = await Promise.all([
      db
        .from("subscription_clinics")
        .select("subscription:clinic_subscriptions(status, trial_end_date)")
        .eq("clinic_id", clinicId),
      db
        .from("verification_events")
        .select("event_type, created_at")
        .eq("clinic_id", clinicId)
        .in("event_type", [
          "APPROVED",
          "CHANGES_REQUESTED",
          "REJECTED",
          "REVOKED_AFTER_APPROVAL",
          "REINSTATED",
          "SUSPENDED",
        ])
        .order("created_at", { ascending: false })
        .limit(5),
    ]);

    const now = Date.now();
    const subRows = (subRes.data ?? []) as Array<{
      subscription?:
        | { status?: string; trial_end_date?: string | null }
        | Array<{ status?: string; trial_end_date?: string | null }>
        | null;
    }>;
    const hasActivePlan = subRows.some((item) => {
      const sub = Array.isArray(item.subscription) ? item.subscription[0] : item.subscription;
      if (!sub) return false;
      if (sub.status === "ACTIVE") return true;
      if (sub.status === "TRIAL_ACTIVE" && sub.trial_end_date && new Date(sub.trial_end_date).getTime() > now) {
        return true;
      }
      return false;
    });
    if (!hasActivePlan) return false;

    const latestEvent = eventsRes.data?.[0]?.event_type;
    if (latestEvent === "SUSPENDED" || latestEvent === "REVOKED_AFTER_APPROVAL") {
      return false;
    }

    return true;
  }

  const { data: op, error: opErr } = await db.rpc("clinic_is_operational", { p_clinic: clinicId });
  if (op === false) return false;
  if (opErr) {
    return isFunctionMissingError(opErr);
  }
  return op === true;
}

export async function previewInvitation(
  db: Client,
  token: string,
  callerEmail?: string
): Promise<import("./team").InvitationPreview> {
  const { z } = await import("zod");
  if (!z.string().uuid().safeParse(token).success) {
    return { valid: false, reason: "NOT_FOUND" };
  }

  // 1. Try public database RPC if available
  const rpcRes = await db.rpc("preview_clinic_invitation", { p_invitation: token });
  if (!rpcRes.error && rpcRes.data) {
    const raw = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
    if (raw && typeof raw === "object") {
      const d = raw as Record<string, unknown>;
      const status = String(d["status"] ?? "");
      const valid = status === "VALID";
      const reasonMap: Record<string, import("./team").InvitationPreview["reason"]> = {
        NOT_FOUND: "NOT_FOUND",
        EXPIRED: "EXPIRED",
        CANCELLED: "CANCELLED",
        ACCEPTED: "ALREADY_ACCEPTED",
        NON_OPERATIONAL: "CLINIC_NOT_OPERATIONAL",
      };
      let rawEmail = typeof d["email"] === "string" ? d["email"] : undefined;
      if (!rawEmail && callerEmail) {
        try {
          const { data: emailRow } = await db
            .from("clinic_invitations")
            .select("email")
            .eq("id", token)
            .maybeSingle();
          if (
            emailRow?.email &&
            emailRow.email.trim().toLowerCase() === callerEmail.trim().toLowerCase()
          ) {
            rawEmail = emailRow.email;
          }
        } catch {
          // Caller lacks direct table read access; keep unmasked email undisclosed
        }
      }
      const maskedEmail =
        typeof d["masked_email"] === "string"
          ? d["masked_email"]
          : rawEmail
            ? maskEmail(rawEmail)
            : undefined;
      return {
        valid,
        reason: valid ? undefined : (reasonMap[status] ?? "NOT_FOUND"),
        clinicId: typeof d["clinic_id"] === "string" ? d["clinic_id"] : undefined,
        clinicName: typeof d["clinic_name"] === "string" ? d["clinic_name"] : undefined,
        role: (d["role"] as "DOCTOR" | "STAFF") ?? undefined,
        email: rawEmail,
        maskedEmail,
        expiresAt: typeof d["expires_at"] === "string" ? d["expires_at"] : undefined,
      };
    }
  }

  // 2. Pure database query fallback (unmigrated environment or unit test mock)
  const { data: inv } = await db.from("clinic_invitations").select("*").eq("id", token).maybeSingle();
  if (!inv || (inv.role !== "DOCTOR" && inv.role !== "STAFF")) return { valid: false, reason: "NOT_FOUND" };

  const { data: clinic } = await db.from("clinics").select("name, display_name, status").eq("id", inv.clinic_id).maybeSingle();
  const clinicName = clinic?.display_name || clinic?.name || "Clinic";
  const maskedEmail = inv.email ? maskEmail(inv.email) : undefined;
  const isMatchingCaller = Boolean(callerEmail && inv.email && callerEmail.trim().toLowerCase() === inv.email.trim().toLowerCase());
  const returnedEmail = isMatchingCaller ? inv.email : undefined;

  if (inv.status === "CANCELLED") {
    return { valid: false, reason: "CANCELLED", clinicName, role: inv.role as "DOCTOR" | "STAFF", email: returnedEmail, maskedEmail };
  }
  if (inv.status === "ACCEPTED") {
    return { valid: false, reason: "ALREADY_ACCEPTED", clinicName, role: inv.role as "DOCTOR" | "STAFF", email: returnedEmail, maskedEmail };
  }

  const operational = await isClinicOperationalForTeamFallback(db, inv.clinic_id);
  if (!operational) {
    return { valid: false, reason: "CLINIC_NOT_OPERATIONAL", clinicName, role: inv.role as "DOCTOR" | "STAFF", email: returnedEmail, maskedEmail };
  }

  if (inv.status === "EXPIRED" || new Date(inv.expires_at).getTime() <= Date.now()) {
    // Persistently mark expired invitation in database if found pending past expiry
    if (inv.status === "PENDING") {
      await db.from("clinic_invitations").update({ status: "EXPIRED" }).eq("id", token);
    }
    return { valid: false, reason: "EXPIRED", clinicName, role: inv.role as "DOCTOR" | "STAFF", email: returnedEmail, maskedEmail, expiresAt: inv.expires_at };
  }

  return {
    valid: true,
    clinicId: inv.clinic_id,
    clinicName,
    role: inv.role as "DOCTOR" | "STAFF",
    email: returnedEmail,
    maskedEmail,
    expiresAt: inv.expires_at,
  };
}

function normalizeDoctorProfileFields(profile: DoctorOnboardingInput) {
  return {
    specialization: profile.specialization || "General Practice",
    department: profile.department ?? null,
    qualification: profile.qualification ?? null,
    experience_years: profile.experience_years ?? 0,
    license_number: profile.license_number ?? null,
    consultation_fee: profile.consultation_fee ?? null,
    bio: profile.bio ?? null,
    status: "ACTIVE" as const,
  };
}

function serializeDoctorOnboardingForRpc(profile: DoctorOnboardingInput) {
  return {
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    specialization: profile.specialization || "General Practice",
    department: profile.department ?? null,
    qualification: profile.qualification ?? null,
    experience_years: profile.experience_years ?? 0,
    license_number: profile.license_number ?? null,
    consultation_fee: profile.consultation_fee ?? null,
    bio: profile.bio ?? null,
  };
}

function parseOnboardingInputs(onboarding?: {
  doctorProfile?: DoctorOnboardingInput | undefined;
  staffProfile?: StaffOnboardingInput | undefined;
}): {
  doctorProfile?: DoctorOnboardingInput | undefined;
  staffProfile?: StaffOnboardingInput | undefined;
} {
  const doctorProfile = onboarding?.doctorProfile
    ? doctorOnboardingSchema.parse({
        ...onboarding.doctorProfile,
        displayName: onboarding.doctorProfile.displayName ?? undefined,
        department: onboarding.doctorProfile.department ?? undefined,
        qualification: onboarding.doctorProfile.qualification ?? undefined,
        license_number: onboarding.doctorProfile.license_number ?? undefined,
        bio: onboarding.doctorProfile.bio ?? undefined,
      })
    : undefined;

  const staffProfile = onboarding?.staffProfile
    ? staffOnboardingSchema.parse({
        ...onboarding.staffProfile,
        displayName: onboarding.staffProfile.displayName ?? undefined,
        phone: onboarding.staffProfile.phone ?? undefined,
      })
    : undefined;

  return { doctorProfile, staffProfile };
}

async function persistAcceptedProfileDetailsFallback(
  db: Client,
  userId: string,
  displayName?: string | null,
  phone?: string | null
): Promise<void> {
  const cleanName = displayName?.trim() || undefined;
  const cleanPhone = phone?.trim() || undefined;
  if (!cleanName && !cleanPhone) return;

  const patch: { display_name?: string; phone?: string } = {};
  if (cleanName) patch.display_name = cleanName;
  if (cleanPhone) patch.phone = cleanPhone;

  const { error } = await db
    .from("profiles")
    .update(patch)
    .eq("id", userId);
  if (error) {
    throw new Error("Failed to save your onboarding profile details.");
  }
}

export async function acceptInvitation(
  db: Client,
  userId: string,
  userEmail: string,
  token: string,
  onboarding?: {
    doctorProfile?: DoctorOnboardingInput | undefined;
    staffProfile?: StaffOnboardingInput | undefined;
  }
): Promise<{ ok: true; clinicId: string; role: "DOCTOR" | "STAFF" }> {
  const { z } = await import("zod");
  if (!z.string().uuid().safeParse(token).success) {
    throw new Error("Invalid invitation token.");
  }

  const parsedOnboarding = parseOnboardingInputs(onboarding);
  const chosenName =
    parsedOnboarding.doctorProfile?.displayName ||
    parsedOnboarding.staffProfile?.displayName ||
    null;

  const rpcDoctorPayload = parsedOnboarding.doctorProfile
    ? serializeDoctorOnboardingForRpc(parsedOnboarding.doctorProfile)
    : null;
  const rpcStaffPayload = parsedOnboarding.staffProfile
    ? {
        ...(parsedOnboarding.staffProfile.displayName
          ? { displayName: parsedOnboarding.staffProfile.displayName }
          : {}),
        ...(parsedOnboarding.staffProfile.phone
          ? { phone: parsedOnboarding.staffProfile.phone }
          : {}),
      }
    : null;

  // 1. Try single atomic database RPC (all writes occur inside one PostgreSQL transaction)
  const rpcRes = await db.rpc("accept_clinic_invitation", {
    p_invitation: token,
    p_display_name: chosenName,
    p_doctor_profile: rpcDoctorPayload,
    p_staff_profile: rpcStaffPayload,
  });

  if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === "object") {
    const d = rpcRes.data as Record<string, unknown>;
    if (d["success"] === false) {
      throw new Error(String(d["error"] || "Failed to accept invitation."));
    }

    const acceptedClinicId = typeof d["clinic_id"] === "string" ? d["clinic_id"].trim() : "";
    const acceptedRole = d["role"];
    if (!acceptedClinicId || (acceptedRole !== "DOCTOR" && acceptedRole !== "STAFF")) {
      throw new Error("Invalid invitation acceptance response.");
    }

    // Zero post-RPC writes: membership, doctor profile, display name, invitation status,
    // audit log, and owner notification all committed or rolled back atomically inside the RPC.
    return {
      ok: true,
      clinicId: acceptedClinicId,
      role: acceptedRole,
    };
  }

  // Forward authoritative business/authorization rejections from the RPC directly
  if (rpcRes.error && !isFunctionMissingError(rpcRes.error)) {
    throw new Error(rpcRes.error.message);
  }

  // 2. Fallback only when the atomic RPC is absent (unmigrated DB or unit test mock)
  const { data: profile } = await db
    .from("profiles")
    .select("status, platform_role")
    .eq("id", userId)
    .maybeSingle();
  if (profile?.status !== "ACTIVE") {
    throw new Error("Active account profile required.");
  }
  if (profile.platform_role && profile.platform_role !== "USER") {
    throw new Error("Platform administrators cannot accept clinic invitations.");
  }

  let privilegedDb = db;
  if (process.env["SUPABASE_SERVICE_ROLE_KEY"] && process.env["SUPABASE_URL"]) {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      privilegedDb = supabaseAdmin as unknown as Client;
    } catch {
      // Keep caller db client in testing/isolated environments
    }
  }

  const { data: inv, error: invError } = await privilegedDb
    .from("clinic_invitations")
    .select("*")
    .eq("id", token)
    .maybeSingle();
  if (invError || !inv) {
    throw new Error("Invitation not found.");
  }

  if (inv.role !== "DOCTOR" && inv.role !== "STAFF") {
    throw new Error("Only doctor or staff invitations are allowed.");
  }

  if (inv.role !== "DOCTOR" && parsedOnboarding.doctorProfile) {
    throw new Error("Doctor profile details are not allowed for non-doctor invitations.");
  }

  if (inv.role !== "STAFF" && parsedOnboarding.staffProfile) {
    throw new Error("Staff profile details are not allowed for non-staff invitations.");
  }

  if (inv.status === "ACCEPTED") {
    throw new Error("This invitation has already been accepted.");
  }
  if (inv.status === "CANCELLED") {
    throw new Error("This invitation has been cancelled by the clinic.");
  }
  if (inv.status === "EXPIRED") {
    throw new Error("This invitation has expired.");
  }
  if (inv.status !== "PENDING") {
    throw new Error("This invitation is no longer valid.");
  }

  if (!userEmail || userEmail.trim().toLowerCase() !== inv.email.trim().toLowerCase()) {
    throw new Error("This invitation was sent to a different email address.");
  }

  const operational = await isClinicOperationalForTeamFallback(privilegedDb, inv.clinic_id);
  if (!operational) {
    throw new Error("This clinic is not currently operational.");
  }

  if (new Date(inv.expires_at).getTime() <= Date.now()) {
    await privilegedDb.from("clinic_invitations").update({ status: "EXPIRED" }).eq("id", token);
    throw new Error("This invitation has expired.");
  }

  // Check if member already exists in clinic
  const { data: existing, error: existingErr } = await privilegedDb
    .from("clinic_members")
    .select("*")
    .eq("clinic_id", inv.clinic_id)
    .eq("user_id", userId)
    .maybeSingle();

  if (existingErr) {
    throw new Error("Could not verify existing clinic membership.");
  }

  if (existing) {
    if (existing.role === "OWNER") {
      throw new Error("Clinic owner membership cannot be modified through an invitation.");
    }
    if (existing.status === "ACTIVE") {
      throw new Error("You are already an active member of this clinic.");
    }
    const { error: reactivateErr } = await privilegedDb
      .from("clinic_members")
      .update({
        role: inv.role,
        status: "ACTIVE",
        joined_at: existing.joined_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id);
    if (reactivateErr) {
      throw new Error("Failed to reactivate clinic membership.");
    }
  } else {
    const { error: memberInsertErr } = await privilegedDb.from("clinic_members").insert({
      clinic_id: inv.clinic_id,
      user_id: userId,
      role: inv.role,
      status: "ACTIVE",
      joined_at: new Date().toISOString(),
    });
    if (memberInsertErr) {
      throw new Error("Failed to create clinic membership.");
    }
  }

  if (inv.role === "DOCTOR") {
    const docFields = normalizeDoctorProfileFields(
      parsedOnboarding.doctorProfile ?? { specialization: "General Practice", experience_years: 0 }
    );
    const { data: existingDoc, error: existingDocErr } = await privilegedDb
      .from("doctor_profiles")
      .select("id")
      .eq("clinic_id", inv.clinic_id)
      .eq("user_id", userId)
      .maybeSingle();

    if (existingDocErr) {
      throw new Error("Failed to look up doctor profile.");
    }

    if (!existingDoc) {
      const { error: insertDocErr } = await privilegedDb.from("doctor_profiles").insert({
        clinic_id: inv.clinic_id,
        user_id: userId,
        ...docFields,
      });
      if (insertDocErr) {
        throw new Error("Failed to save doctor profile details.");
      }
    } else if (parsedOnboarding.doctorProfile) {
      const { error: updateDocErr } = await privilegedDb
        .from("doctor_profiles")
        .update({
          clinic_id: inv.clinic_id,
          user_id: userId,
          ...docFields,
        })
        .eq("id", existingDoc.id);
      if (updateDocErr) {
        throw new Error("Failed to save doctor profile details.");
      }
    } else {
      const { error: reactivateDocErr } = await privilegedDb
        .from("doctor_profiles")
        .update({ status: "ACTIVE" })
        .eq("id", existingDoc.id);
      if (reactivateDocErr) {
        throw new Error("Failed to reactivate doctor profile.");
      }
    }
  }

  await persistAcceptedProfileDetailsFallback(
    privilegedDb,
    userId,
    chosenName,
    inv.role === "STAFF" ? parsedOnboarding.staffProfile?.phone : undefined
  );

  const { error: acceptUpdateErr } = await privilegedDb
    .from("clinic_invitations")
    .update({ status: "ACCEPTED" })
    .eq("id", token);
  if (acceptUpdateErr) {
    throw new Error("Failed to mark invitation as accepted.");
  }

  const { error: auditErr } = await privilegedDb.from("audit_logs").insert({
    clinic_id: inv.clinic_id,
    user_id: userId,
    action: "MEMBER_INVITATION_ACCEPTED",
    entity_type: "CLINIC_INVITATION",
    entity_id: token,
    metadata: { role: inv.role, email: inv.email },
  });
  if (auditErr) {
    throw new Error("Failed to record invitation audit entry.");
  }

  // Notify clinic owner
  try {
    const { data: clinicRow } = await privilegedDb.from("clinics").select("owner_user_id, display_name, name").eq("id", inv.clinic_id).maybeSingle();
    if (clinicRow?.owner_user_id) {
      const { data: memberProfile } = await privilegedDb.from("profiles").select("display_name").eq("id", userId).maybeSingle();
      const memberName = memberProfile?.display_name || userEmail;
      const roleLabel = inv.role === "DOCTOR" ? "Doctor" : "Staff";
      const clinicName = clinicRow.display_name || clinicRow.name || "Clinic";

      const { data: existingNotice } = await privilegedDb
        .from("notifications")
        .select("id")
        .eq("recipient_user_id", clinicRow.owner_user_id)
        .eq("related_entity_id", token)
        .maybeSingle();

      if (!existingNotice) {
        await privilegedDb.from("notifications").insert({
          clinic_id: inv.clinic_id,
          recipient_user_id: clinicRow.owner_user_id,
          title: `New ${roleLabel} Joined`,
          message: `${memberName} has joined ${clinicName} as a ${roleLabel}.`,
          type: "MEMBER_JOINED",
          is_read: false,
          related_entity_id: token,
          related_entity_type: "CLINIC_INVITATION",
        });
      }
    }
  } catch {
    // Non-blocking notification creation
  }

  return { ok: true, clinicId: inv.clinic_id, role: inv.role as "DOCTOR" | "STAFF" };
}

export async function inviteMember(
  db: Client,
  clinicId: string,
  email: string,
  role: "DOCTOR" | "STAFF",
  callerUserId: string,
  options?: { skipEmailDelivery?: boolean | undefined } | undefined
): Promise<{ ok: true; invitationId?: string | undefined; senderEmail?: string | undefined }> {
  await assertTeamOwner(db, callerUserId, clinicId);
  const cleanEmail = email.toLowerCase().trim();

  // Validate Gmail connection beforehand when email delivery is not skipped
  let senderEmail: string | undefined;
  if (!options?.skipEmailDelivery) {
    const { getClinicGmailStatus } = await import("./gmail.server");
    const gmailStatus = await getClinicGmailStatus(clinicId);
    if (!gmailStatus.connected) {
      throw new Error(
        "Gmail not connected. Doctor and Staff invitations must be sent from your clinic's authorized Gmail address. Please connect your clinic's Gmail account before sending invitations."
      );
    }
    senderEmail = gmailStatus.senderEmail;
  }

  // 1. Try atomic database RPC
  const rpcRes = await (db as unknown as DynamicRpcClient).rpc("invite_clinic_member", {
    p_clinic: clinicId,
    p_email: cleanEmail,
    p_role: role,
  });
  let invitationId: string | undefined;
  if (!rpcRes.error && rpcRes.data) {
    invitationId = String(rpcRes.data);
  } else if (rpcRes.error && !isFunctionMissingError(rpcRes.error)) {
    throw new Error(rpcRes.error.message);
  }

  // 2. Direct fallback
  if (!invitationId) {
    const { data: existingPending } = await db
      .from("clinic_invitations")
      .select("id")
      .eq("clinic_id", clinicId)
      .eq("email", cleanEmail)
      .eq("status", "PENDING")
      .maybeSingle();

    if (existingPending) {
      throw new Error("A pending invitation already exists for this email.");
    }

    const { data: newInv, error: insertError } = await db
      .from("clinic_invitations")
      .insert({
        clinic_id: clinicId,
        email: cleanEmail,
        role,
        invited_by: callerUserId,
        status: "PENDING",
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      })
      .select("id")
      .single();

    if (insertError || !newInv) {
      throw new Error("Failed to create invitation.");
    }

    invitationId = newInv.id;

    await db.from("audit_logs").insert({
      clinic_id: clinicId,
      user_id: callerUserId,
      action: "MEMBER_INVITED",
      entity_type: "CLINIC_INVITATION",
      entity_id: newInv.id,
      metadata: { role },
    });
  }

  // 3. Deliver email via clinic's authorized Gmail account
  if (!options?.skipEmailDelivery && invitationId) {
    const { sendClinicInvitationEmail } = await import("./gmail.server");
    const { data: clinic } = await db.from("clinics").select("name, display_name").eq("id", clinicId).maybeSingle();
    const clinicName = clinic?.display_name || clinic?.name || "Clinic";

    try {
      await sendClinicInvitationEmail({
        clinicId,
        clinicName,
        recipientEmail: cleanEmail,
        role,
        token: invitationId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });
    } catch (deliveryErr) {
      // Rollback newly created invitation so UI never claims success when email send fails
      await db.from("clinic_invitations").delete().eq("id", invitationId);
      throw deliveryErr;
    }
  }

  return { ok: true, invitationId, senderEmail };
}

export async function cancelInvitation(
  db: Client,
  clinicId: string,
  invitationId: string,
  callerUserId: string
): Promise<{ ok: true }> {
  await assertTeamOwner(db, callerUserId, clinicId);

  // 1. Try atomic database RPC
  const rpcRes = await (db as unknown as DynamicRpcClient).rpc("cancel_clinic_invitation", {
    p_invitation: invitationId,
  });
  if (!rpcRes.error) {
    return { ok: true };
  }
  if (rpcRes.error && !isFunctionMissingError(rpcRes.error)) {
    throw new Error(rpcRes.error.message);
  }

  // 2. Direct fallback
  const { data: inv, error: readError } = await db
    .from("clinic_invitations")
    .select("*")
    .eq("id", invitationId)
    .eq("clinic_id", clinicId)
    .maybeSingle();

  if (readError || !inv) {
    throw new Error("Invitation not found.");
  }
  if (inv.status !== "PENDING") {
    throw new Error("Only pending invitations can be cancelled.");
  }

  const { error: updateError } = await db
    .from("clinic_invitations")
    .update({ status: "CANCELLED" })
    .eq("id", invitationId)
    .eq("status", "PENDING");

  if (updateError) {
    throw new Error("Failed to cancel invitation.");
  }

  await db.from("audit_logs").insert({
    clinic_id: clinicId,
    user_id: callerUserId,
    action: "MEMBER_INVITATION_CANCELLED",
    entity_type: "CLINIC_INVITATION",
    entity_id: invitationId,
    metadata: { role: inv.role },
  });

  return { ok: true };
}

export async function setMemberStatus(
  db: Client,
  clinicId: string,
  memberId: string,
  status: "ACTIVE" | "SUSPENDED" | "REMOVED",
  callerUserId: string
): Promise<{ ok: true }> {
  await assertTeamOwner(db, callerUserId, clinicId);

  // 1. Try atomic database RPC
  const rpcRes = await (db as unknown as DynamicRpcClient).rpc("set_clinic_member_status", {
    p_member: memberId,
    p_status: status,
  });
  if (!rpcRes.error) {
    return { ok: true };
  }
  if (rpcRes.error && !isFunctionMissingError(rpcRes.error)) {
    throw new Error(rpcRes.error.message);
  }

  // 2. Direct fallback
  const { data: member, error: readError } = await db
    .from("clinic_members")
    .select("*")
    .eq("id", memberId)
    .eq("clinic_id", clinicId)
    .maybeSingle();

  if (readError || !member) {
    throw new Error("Member not found.");
  }
  if (member.role !== "DOCTOR" && member.role !== "STAFF") {
    throw new Error("This membership cannot be changed here.");
  }
  if (member.user_id === callerUserId) {
    throw new Error("You cannot change your own membership.");
  }

  const { error: updateError } = await db
    .from("clinic_members")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("id", memberId);

  if (updateError) {
    throw new Error("Failed to update member status.");
  }

  await db.from("audit_logs").insert({
    clinic_id: clinicId,
    user_id: callerUserId,
    action: "MEMBER_STATUS_CHANGED",
    entity_type: "CLINIC_MEMBER",
    entity_id: memberId,
    metadata: { from: member.status, to: status },
  });

  return { ok: true };
}

export async function readDoctorSelf(db: Client, clinicId: string, userId: string) {
  await assertTeamDoctor(db, userId, clinicId);
  const { data, error } = await db
    .from("doctor_profiles")
    .select("*")
    .eq("clinic_id", clinicId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error("Doctor profile couldn't load. Please try again.");
  if (!data) return null;

  const names = await resolveClinicMemberNameMap(db, clinicId, [userId]);
  return { ...data, display_name: names.get(userId) ?? null };
}

export async function editDoctorSelf(
  db: Client,
  clinicId: string,
  userId: string,
  updatedAt: string,
  input: unknown,
  displayName?: string
) {
  await assertTeamDoctor(db, userId, clinicId);
  const { data: existing, error: findError } = await db
    .from("doctor_profiles")
    .select("id")
    .eq("clinic_id", clinicId)
    .eq("user_id", userId)
    .maybeSingle();

  if (findError || !existing) {
    throw new Error("Doctor profile not found.");
  }

  const updated = await editDoctor(db, clinicId, existing.id, updatedAt, input, userId);

  if (displayName && typeof displayName === "string" && displayName.trim()) {
    const cleanName = displayName.trim().slice(0, 120);
    await db.from("profiles").update({ display_name: cleanName }).eq("id", userId);
    return { ...updated, display_name: cleanName };
  }

  const names = await resolveClinicMemberNameMap(db, clinicId, [userId]);
  return { ...updated, display_name: names.get(userId) ?? null };
}

export async function readStaffSelf(db: Client, clinicId: string, userId: string): Promise<import("./team").StaffSelfProfile> {
  await assertTeamStaff(db, userId, clinicId);
  const [memberRes, profileRes, clinicRes] = await Promise.all([
    db.from("clinic_members").select("*").eq("clinic_id", clinicId).eq("user_id", userId).maybeSingle(),
    db.from("profiles").select("id, display_name, avatar_url").eq("id", userId).maybeSingle(),
    db.from("clinics").select("id, name, display_name, address, city, state, phone, email, status").eq("id", clinicId).maybeSingle(),
  ]);

  if (memberRes.error || !memberRes.data) throw new Error("Staff membership couldn't load. Please try again.");
  return {
    member: memberRes.data,
    profile: profileRes.data ?? { id: userId, display_name: null, avatar_url: null },
    clinic: clinicRes.data ?? null,
  };
}

export async function editStaffDisplayName(
  db: Client,
  clinicId: string,
  userId: string,
  displayName: string
) {
  await assertTeamStaff(db, userId, clinicId);
  const cleanName = displayName.trim().slice(0, 120);
  if (!cleanName) throw new Error("Display name cannot be empty.");

  const { error } = await db.from("profiles").update({ display_name: cleanName }).eq("id", userId);
  if (error) throw new Error("Failed to update profile name.");

  await db.from("audit_logs").insert({
    clinic_id: clinicId,
    user_id: userId,
    action: "STAFF_PROFILE_UPDATED",
    entity_type: "CLINIC_MEMBER",
    entity_id: userId,
    metadata: { changed_fields: ["display_name"] },
  });

  return { ok: true, displayName: cleanName };
}


