/**
 * Clinic Gmail OAuth 2.0 and Invitation Email Delivery Service.
 *
 * Implements Google's official Gmail API (OAuth 2.0) with multi-tenant clinic isolation.
 * Strictly enforces that invitation emails are sent ONLY from the inviting clinic's
 * authorized registered Gmail address. Supabase Auth mailer is NEVER used as a fallback.
 */

import crypto from "node:crypto";
import { buildMimeMessage, buildPatientActivationMimeMessage, base64UrlEncode } from "./invitation-email";

type UntypedRow = {
  clinic_id: string;
  sender_email: string;
  encrypted_refresh_token: string;
  iv: string;
  tag: string;
  connected_at: string;
  status: "ACTIVE" | "REVOKED";
  [key: string]: unknown;
};
type UntypedQueryResult = PromiseLike<{ data: UntypedRow | null; error: { message?: string } | null }>;
type UntypedQuery = UntypedQueryResult & {
  select: (...args: unknown[]) => UntypedQuery;
  insert: (values: Record<string, unknown>) => UntypedQuery;
  update: (values: Record<string, unknown>) => UntypedQuery;
  upsert: (values: Record<string, unknown>, opts?: Record<string, unknown>) => UntypedQuery;
  delete: () => UntypedQuery;
  eq: (col: string, val: unknown) => UntypedQuery;
  maybeSingle: () => UntypedQueryResult;
  single: () => UntypedQueryResult;
};
type UntypedDb = { from: (table: string) => UntypedQuery };

export interface GmailConnectionRecord {
  clinicId: string;
  senderEmail: string;
  encryptedRefreshToken: string;
  iv: string;
  tag: string;
  connectedAt: string;
  status: "ACTIVE" | "REVOKED";
}

export interface ClinicGmailStatus {
  connected: boolean;
  senderEmail?: string | undefined;
  status: "CONNECTED" | "NOT_CONNECTED" | "REVOKED" | "UNCONFIGURED";
  configured: boolean;
}

// In-memory / server cache for clinic credentials (populated from DB or tests)
const memoryCredentialsStore = new Map<string, GmailConnectionRecord>();

/**
 * Returns the canonical application URL for OAuth redirects and invite links.
 * Never defaults to localhost in production.
 */
export function getCanonicalAppUrl(): string {
  if (process.env["APP_URL"]) {
    return process.env["APP_URL"].replace(/\/+$/, "");
  }
  if (process.env["VITE_APP_URL"]) {
    return process.env["VITE_APP_URL"].replace(/\/+$/, "");
  }
  if (process.env["PUBLIC_SITE_URL"]) {
    return process.env["PUBLIC_SITE_URL"].replace(/\/+$/, "");
  }
  if (process.env["SITE_URL"]) {
    return process.env["SITE_URL"].replace(/\/+$/, "");
  }
  if (process.env["CF_PAGES_URL"]) {
    const cfUrl = process.env["CF_PAGES_URL"].trim();
    return (cfUrl.startsWith("http://") || cfUrl.startsWith("https://") ? cfUrl : `https://${cfUrl}`).replace(/\/+$/, "");
  }
  if (process.env["VERCEL_PROJECT_PRODUCTION_URL"]) {
    return `https://${process.env["VERCEL_PROJECT_PRODUCTION_URL"]}`.replace(/\/+$/, "");
  }
  if (process.env["VERCEL_URL"]) {
    return `https://${process.env["VERCEL_URL"]}`.replace(/\/+$/, "");
  }
  if (process.env["NODE_ENV"] === "production") {
    // In production without APP_URL, fallback to verified production domain
    return "https://careflow-ai-ten.vercel.app";
  }
  return "http://localhost:8080";
}

export function getGoogleClientId(): string | undefined {
  return (
    process.env["GOOGLE_GMAIL_CLIENT_ID"] ||
    process.env["GOOGLE_CLIENT_ID"] ||
    process.env["VITE_GOOGLE_GMAIL_CLIENT_ID"]
  );
}

export function getGoogleClientSecret(): string | undefined {
  return (
    process.env["GOOGLE_GMAIL_CLIENT_SECRET"] ||
    process.env["GOOGLE_CLIENT_SECRET"] ||
    process.env["VITE_GOOGLE_GMAIL_CLIENT_SECRET"]
  );
}

export function getGoogleRedirectUri(): string {
  return (
    process.env["GOOGLE_GMAIL_REDIRECT_URI"] ||
    process.env["GOOGLE_REDIRECT_URI"] ||
    `${getCanonicalAppUrl()}/api/auth/callback/google-gmail`
  );
}

function getEncryptionKey(): Buffer {
  const secret =
    process.env["GMAIL_TOKEN_ENCRYPTION_KEY"]?.trim() ||
    process.env["GMAIL_CREDENTIALS_ENCRYPTION_KEY"]?.trim();
  if (!secret) {
    throw new Error(
      "Gmail token encryption key is not configured on the server (GMAIL_TOKEN_ENCRYPTION_KEY)."
    );
  }
  return crypto.createHash("sha256").update(secret).digest();
}

export function sanitizeGmailReturnToPath(value: unknown, fallback = "/clinic/dashboard"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return fallback;
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, "https://careflow.local");
    if (parsed.origin !== "https://careflow.local") {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

function getOAuthStateSigningKey(): Buffer | null {
  const secret =
    process.env["GMAIL_TOKEN_ENCRYPTION_KEY"]?.trim() ||
    process.env["GMAIL_CREDENTIALS_ENCRYPTION_KEY"]?.trim();
  if (!secret) return null;
  return crypto.createHash("sha256").update(`oauth-state:${secret}`).digest();
}

function computeOAuthStateSig(payloadWithoutSig: string, key: Buffer): string {
  return crypto.createHmac("sha256", key).update(payloadWithoutSig).digest("base64url");
}

export function verifyGoogleOAuthState(stateRaw: string): {
  clinicId: string;
  nonce: string;
  returnTo: string;
} {
  let parsed: unknown;
  try {
    const stateJson = Buffer.from(stateRaw, "base64url").toString("utf8");
    parsed = JSON.parse(stateJson);
  } catch {
    throw new Error("Invalid authorization state.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid authorization state.");
  }

  const state = parsed as {
    clinicId?: unknown;
    nonce?: unknown;
    timestamp?: unknown;
    returnTo?: unknown;
    sig?: unknown;
  };

  const clinicId = typeof state.clinicId === "string" ? state.clinicId.trim() : "";
  const nonce = typeof state.nonce === "string" ? state.nonce.trim() : "";
  const timestamp = typeof state.timestamp === "number" ? state.timestamp : 0;
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!uuidRegex.test(clinicId) || !nonce) {
    throw new Error("Invalid authorization state.");
  }

  // Enforce 30-minute OAuth state lifetime
  const now = Date.now();
  if (!Number.isFinite(timestamp) || timestamp <= 0 || now - timestamp > 30 * 60 * 1000 || timestamp - now > 5 * 60 * 1000) {
    throw new Error("Authorization session expired. Please reconnect Gmail from Settings.");
  }

  const signingKey = getOAuthStateSigningKey();
  if (!signingKey) {
    throw new Error("Gmail encryption key is not configured on the server.");
  }

  const returnTo = typeof state.returnTo === "string" ? state.returnTo : undefined;
  const payloadBase: { clinicId: string; nonce: string; timestamp: number; returnTo?: string } = {
    clinicId,
    nonce,
    timestamp,
  };
  if (returnTo !== undefined) {
    payloadBase.returnTo = returnTo;
  }

  const expectedSig = computeOAuthStateSig(JSON.stringify(payloadBase), signingKey);
  const providedSig = typeof state.sig === "string" ? state.sig : "";
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  const providedBuf = Buffer.from(providedSig, "utf8");
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new Error("Invalid authorization state signature.");
  }

  return {
    clinicId,
    nonce,
    returnTo: sanitizeGmailReturnToPath(returnTo),
  };
}

/** Encrypts sensitive refresh tokens using AES-256-GCM before storage */
export function encryptToken(token: string): { ciphertext: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  let ciphertext = cipher.update(token, "utf8", "base64");
  ciphertext += cipher.final("base64");
  const tag = cipher.getAuthTag().toString("base64");
  return { ciphertext, iv: iv.toString("base64"), tag };
}

/** Decrypts AES-256-GCM tokens strictly inside secure server memory */
export function decryptToken(ciphertext: string, iv: string, tag: string): string {
  const decipher = crypto.createDecipheriv("aes-256-gcm", getEncryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  let decrypted = decipher.update(ciphertext, "base64", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

/** Checks whether Google OAuth is configured in the environment */
export function isGoogleOAuthConfigured(): boolean {
  return Boolean(getGoogleClientId() && getGoogleClientSecret());
}

async function getAdminDb() {
  if (!process.env["SUPABASE_URL"] || !process.env["SUPABASE_SERVICE_ROLE_KEY"]) {
    return null;
  }
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return supabaseAdmin;
  } catch {
    return null;
  }
}

/**
 * Loads the clinic Gmail connection record from in-memory cache or persistent database.
 * Ensures connection availability across serverless container invocations.
 */
export async function loadClinicGmailConnectionRecord(
  clinicId: string
): Promise<GmailConnectionRecord | null> {
  const cached = memoryCredentialsStore.get(clinicId);
  if (cached) {
    return cached;
  }

  try {
    const db = await getAdminDb();
    if (!db) {
      return null;
    }
    const { data, error } = await (db as unknown as UntypedDb)
      .from("clinic_gmail_connections")
      .select("clinic_id, sender_email, encrypted_refresh_token, iv, tag, status, connected_at")
      .eq("clinic_id", clinicId)
      .maybeSingle();

    if (error || !data) {
      return null;
    }

    const record: GmailConnectionRecord = {
      clinicId: data.clinic_id,
      senderEmail: data.sender_email,
      encryptedRefreshToken: data.encrypted_refresh_token,
      iv: data.iv,
      tag: data.tag,
      connectedAt: data.connected_at,
      status: data.status as "ACTIVE" | "REVOKED",
    };

    memoryCredentialsStore.set(clinicId, record);
    return record;
  } catch {
    return null;
  }
}

/**
 * Generates the Google OAuth 2.0 authorization URL for a clinic owner.
 * Requests minimum scopes: gmail.send and userinfo.email.
 */
export function generateGoogleOAuthUrl(clinicId: string, stateNonce: string, returnTo?: string): string {
  const clientId = getGoogleClientId();
  if (!clientId) {
    throw new Error("Google OAuth Client ID is not configured on the server.");
  }

  const redirectUri = getGoogleRedirectUri();
  const scopes = [
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/userinfo.email",
  ].join(" ");

  const statePayloadObj: { clinicId: string; nonce: string; timestamp: number; returnTo?: string; sig?: string } = {
    clinicId,
    nonce: stateNonce,
    timestamp: Date.now(),
  };
  if (returnTo) {
    statePayloadObj.returnTo = sanitizeGmailReturnToPath(returnTo);
  }
  const signingKey = getOAuthStateSigningKey();
  if (signingKey) {
    statePayloadObj.sig = computeOAuthStateSig(JSON.stringify(statePayloadObj), signingKey);
  }

  const statePayload = Buffer.from(
    JSON.stringify(statePayloadObj)
  ).toString("base64url");

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes,
    access_type: "offline",
    prompt: "consent",
    state: statePayload,
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/**
 * Exchanges Google OAuth authorization code for tokens, verifies that the authorized
 * Gmail matches the clinic's registered email address, and stores encrypted credentials.
 */
export async function exchangeAndStoreGoogleAuth(
  code: string,
  clinicId: string,
  expectedClinicEmail: string
): Promise<{ success: true; senderEmail: string }> {
  const clientId = getGoogleClientId();
  const clientSecret = getGoogleClientSecret();

  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth credentials are not configured on the server.");
  }

  const redirectUri = getGoogleRedirectUri();

  // 1. Exchange code with Google
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Google OAuth authorization failed: ${errText}`);
  }

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  if (!tokenData.access_token) {
    throw new Error("Google did not return an access token.");
  }

  // 2. Fetch authenticated user's email from Google
  const userinfoRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });

  if (!userinfoRes.ok) {
    throw new Error("Failed to verify authorized Google account identity.");
  }

  const userinfo = (await userinfoRes.json()) as { email?: string; verified_email?: boolean };
  const authorizedEmail = userinfo.email?.toLowerCase().trim();

  if (!authorizedEmail) {
    throw new Error("Could not determine authorized Gmail address.");
  }

  // 3. Strict verification: Authorized Gmail MUST match clinic registered email when configured
  const cleanExpected = expectedClinicEmail.toLowerCase().trim();
  if (cleanExpected && authorizedEmail !== cleanExpected) {
    throw new Error(
      `Account mismatch: The authorized Google account (${authorizedEmail}) does not match this clinic's registered email (${cleanExpected}). Please authorize using the clinic's registered Gmail account.`
    );
  }

  if (!tokenData.refresh_token) {
    // If prompt=consent was not provided or re-authorizing without refresh token,
    // check if we already have an existing record for this clinic
    const existing = await loadClinicGmailConnectionRecord(clinicId);
    if (!existing) {
      throw new Error(
        "Google did not provide a refresh token. Please revoke access in your Google Account security settings and reconnect to grant offline access."
      );
    }
    // Update existing record status
    existing.status = "ACTIVE";
    existing.senderEmail = authorizedEmail;
    memoryCredentialsStore.set(clinicId, existing);

    try {
      const db = await getAdminDb();
      if (db) {
        await (db as unknown as UntypedDb)
          .from("clinic_gmail_connections")
          .update({
            sender_email: authorizedEmail,
            status: "ACTIVE",
            updated_at: new Date().toISOString(),
          })
          .eq("clinic_id", clinicId);
      }
    } catch (dbErr) {
      console.error("[Gmail OAuth] Failed to update existing connection status in database:", dbErr);
    }

    return { success: true, senderEmail: authorizedEmail };
  }

  // 4. Encrypt and store refresh token safely
  const { ciphertext, iv, tag } = encryptToken(tokenData.refresh_token);
  const record: GmailConnectionRecord = {
    clinicId,
    senderEmail: authorizedEmail,
    encryptedRefreshToken: ciphertext,
    iv,
    tag,
    connectedAt: new Date().toISOString(),
    status: "ACTIVE",
  };

  memoryCredentialsStore.set(clinicId, record);

  // 5. Persist to Supabase database for persistent serverless access
  try {
    const db = await getAdminDb();
    if (db) {
      const { error: upsertErr } = await (db as unknown as UntypedDb)
        .from("clinic_gmail_connections")
        .upsert(
          {
            clinic_id: clinicId,
            sender_email: authorizedEmail,
            encrypted_refresh_token: ciphertext,
            iv,
            tag,
            status: "ACTIVE",
            updated_at: new Date().toISOString(),
          },
          { onConflict: "clinic_id" }
        );

      if (upsertErr) {
        console.error("[Gmail OAuth] Failed to persist connection in database:", upsertErr);
      }
    }
  } catch (dbErr) {
    console.error("[Gmail OAuth] Database error persisting connection:", dbErr);
  }

  return { success: true, senderEmail: authorizedEmail };
}

/**
 * Returns the Gmail connection status for a clinic.
 */
export async function getClinicGmailStatus(clinicId: string): Promise<ClinicGmailStatus> {
  const configured = isGoogleOAuthConfigured();
  const record = await loadClinicGmailConnectionRecord(clinicId);

  if (!record || record.status !== "ACTIVE") {
    return {
      connected: false,
      status: record?.status === "REVOKED" ? "REVOKED" : configured ? "NOT_CONNECTED" : "UNCONFIGURED",
      configured,
      senderEmail: record?.senderEmail,
    };
  }

  return {
    connected: true,
    status: "CONNECTED",
    configured,
    senderEmail: record.senderEmail,
  };
}

/**
 * Disconnects/revokes the Gmail connection for a clinic.
 */
export async function disconnectClinicGmail(clinicId: string): Promise<{ ok: true }> {
  const record = memoryCredentialsStore.get(clinicId);
  if (record) {
    record.status = "REVOKED";
  }

  try {
    const db = await getAdminDb();
    if (db) {
      await (db as unknown as UntypedDb)
        .from("clinic_gmail_connections")
        .update({ status: "REVOKED", updated_at: new Date().toISOString() })
        .eq("clinic_id", clinicId);
    }
  } catch (err) {
    console.error("[Gmail Disconnect] Failed to update status in DB:", err);
  }

  return { ok: true };
}

/**
 * Obtains a fresh access token using the stored encrypted refresh token.
 */
async function getFreshAccessToken(record: GmailConnectionRecord): Promise<string> {
  const clientId = getGoogleClientId();
  const clientSecret = getGoogleClientSecret();

  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth credentials missing on server.");
  }

  const refreshToken = decryptToken(record.encryptedRefreshToken, record.iv, record.tag);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    if (errText.includes("invalid_grant")) {
      record.status = "REVOKED";
      try {
        const db = await getAdminDb();
        if (db) {
          await (db as unknown as UntypedDb)
            .from("clinic_gmail_connections")
            .update({ status: "REVOKED", updated_at: new Date().toISOString() })
            .eq("clinic_id", record.clinicId);
        }
      } catch {
        // Non-fatal DB update
      }
      throw new Error("Clinic Gmail authorization has expired or been revoked. Please reconnect the clinic's Gmail account.");
    }
    throw new Error(`Failed to refresh Gmail access token: ${errText}`);
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("Google token refresh did not return an access token.");
  }

  return data.access_token;
}

/**
 * Sends a Doctor or Staff invitation email using the clinic's authorized Gmail account.
 * Throws a descriptive error if Gmail is not connected or delivery fails.
 */
export async function sendClinicInvitationEmail(params: {
  clinicId: string;
  clinicName: string;
  recipientEmail: string;
  role: "DOCTOR" | "STAFF";
  token: string;
  expiresAt: string | Date;
}): Promise<{ ok: true; messageId: string; senderEmail: string }> {
  const record = await loadClinicGmailConnectionRecord(params.clinicId);

  // CRITICAL REQUIREMENT: Never silently send from Supabase Auth or another address!
  if (!record || record.status !== "ACTIVE") {
    throw new Error(
      "Gmail account not connected. Doctor and Staff invitations must be sent from your clinic's authorized Gmail address. Please connect your clinic's Gmail account in Settings before sending invitations."
    );
  }

  const accessToken = await getFreshAccessToken(record);
  const appUrl = getCanonicalAppUrl();

  const rawMime = buildMimeMessage({
    clinicName: params.clinicName,
    senderEmail: record.senderEmail,
    recipientEmail: params.recipientEmail,
    role: params.role,
    token: params.token,
    expiresAt: params.expiresAt,
    appUrl,
  });

  const encodedMessage = base64UrlEncode(rawMime);

  const sendRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw: encodedMessage }),
  });

  if (!sendRes.ok) {
    const status = sendRes.status;
    const errText = await sendRes.text();

    if (status === 429 || (status === 403 && errText.includes("quotaExceeded"))) {
      throw new Error("Gmail sending quota exceeded for this account. Please try again later.");
    }
    if (status === 401) {
      record.status = "REVOKED";
      try {
        const db = await getAdminDb();
        if (db) {
          await (db as unknown as UntypedDb)
            .from("clinic_gmail_connections")
            .update({ status: "REVOKED", updated_at: new Date().toISOString() })
            .eq("clinic_id", record.clinicId);
        }
      } catch {
        // Non-fatal
      }
      throw new Error("Clinic Gmail authorization was rejected. Please reconnect the clinic's Gmail account.");
    }
    throw new Error(`Gmail API delivery failed (${status}): ${errText}`);
  }

  const resData = (await sendRes.json()) as { id: string };
  return { ok: true, messageId: resData.id, senderEmail: record.senderEmail };
}

/**
 * Sends a patient self-registration activation email using the clinic's authorized Gmail account.
 * Securely delivers the Supabase-generated action link to the patient.
 * Throws a descriptive error if Gmail is not connected or delivery fails.
 */
export async function sendPatientActivationEmail(params: {
  clinicId: string;
  clinicName: string;
  recipientEmail: string;
  patientName?: string | undefined;
  actionLink: string;
}): Promise<{ ok: true; messageId: string; senderEmail: string }> {
  const record = await loadClinicGmailConnectionRecord(params.clinicId);

  // CRITICAL REQUIREMENT: Never silently send from Supabase Auth or another clinic's address!
  if (!record || record.status !== "ACTIVE") {
    throw new Error(
      "Clinic Gmail account is not connected. Patient activation emails must be sent from your clinic's authorized Gmail address. Please connect your clinic's Gmail account in Settings."
    );
  }

  const accessToken = await getFreshAccessToken(record);

  const rawMime = buildPatientActivationMimeMessage({
    clinicName: params.clinicName,
    senderEmail: record.senderEmail,
    recipientEmail: params.recipientEmail,
    patientName: params.patientName,
    activationUrl: params.actionLink,
  });

  const encodedMessage = base64UrlEncode(rawMime);

  const sendRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw: encodedMessage }),
  });

  if (!sendRes.ok) {
    const status = sendRes.status;
    const errText = await sendRes.text();

    if (status === 429 || (status === 403 && errText.includes("quotaExceeded"))) {
      throw new Error("Gmail sending quota exceeded for this account. Please try again later.");
    }
    if (status === 401) {
      record.status = "REVOKED";
      try {
        const db = await getAdminDb();
        if (db) {
          await (db as unknown as UntypedDb)
            .from("clinic_gmail_connections")
            .update({ status: "REVOKED", updated_at: new Date().toISOString() })
            .eq("clinic_id", record.clinicId);
        }
      } catch {
        // Non-fatal
      }
      throw new Error("Clinic Gmail authorization was rejected. Please reconnect the clinic's Gmail account.");
    }
    throw new Error(`Gmail API delivery failed (${status}): ${errText}`);
  }

  const resData = (await sendRes.json()) as { id: string };
  return { ok: true, messageId: resData.id, senderEmail: record.senderEmail };
}

/**
 * Test & Internal Helper: registers a clinic Gmail connection record.
 */
export function setClinicGmailConnectionRecord(record: GmailConnectionRecord): void {
  memoryCredentialsStore.set(record.clinicId, record);
}

/**
 * Test & Internal Helper: clears all clinic Gmail connections.
 */
export function clearClinicGmailConnections(): void {
  memoryCredentialsStore.clear();
}
