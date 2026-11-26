/**
 * Server-only Platform Governance Document Ingestion Utility (Phase-2 Sub-Stage 2.1).
 *
 * Responsibilities:
 * 1. Semantic Chunking: Splits Markdown governance documentation into structured,
 *    overlapping passages (500–1000 characters).
 * 2. Vector Embedding: Generates 3072-dimension embeddings via gemini-embedding-001 (embedPassages).
 * 3. Secure Storage & Approval: Stores master records in rag.documents with domain: 'CONFIDENTIAL',
 *    chunk records in rag.confidential_chunks, and marks documents as 'APPROVED' via audited RPC.
 */

import fs from "node:fs";
import path from "node:path";
import {
  EMBEDDING_DIMS,
  type KnowledgeDomain,
} from "@/lib/rag";
import {
  embedPassages,
  embedTexts,
  toVec,
  type Embed,
  type Rpc,
} from "@/lib/rag.server";

// ---------------------------------------------------------------------------
// 1. Types & Interfaces
// ---------------------------------------------------------------------------

export interface ChunkMarkdownOptions {
  minChars?: number | undefined;
  maxChars?: number | undefined;
  overlapChars?: number | undefined;
}

export interface GovernanceDocumentInput {
  title: string;
  sourceKey: string;
  content: string;
  domain?: "CONFIDENTIAL" | undefined;
}

export interface IngestOptions {
  embed?: Embed | undefined;
  chunkOptions?: ChunkMarkdownOptions | undefined;
}

export interface IngestAllOptions extends IngestOptions {
  documents?: GovernanceDocumentInput[] | undefined;
}

export interface IngestChunkResult {
  chunkIndex: number;
  content: string;
  embedding: number[];
}

export interface IngestResult {
  documentId: string;
  title: string;
  sourceKey: string;
  domain: "CONFIDENTIAL";
  approvalStatus: "APPROVED";
  chunkCount: number;
  chunks: IngestChunkResult[];
}

// ---------------------------------------------------------------------------
// 2. Semantic Markdown Chunking Engine
// ---------------------------------------------------------------------------

const DEFAULT_MIN_CHARS = 500;
const DEFAULT_MAX_CHARS = 1000;
const DEFAULT_OVERLAP_CHARS = 150;

/**
 * Splits Markdown content into semantically coherent chunks (500–1000 characters),
 * preserving headings, paragraph boundaries, and carrying overlapping context.
 */
export function chunkMarkdown(
  text: string,
  options: ChunkMarkdownOptions = {}
): string[] {
  const minChars = options.minChars ?? DEFAULT_MIN_CHARS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const overlapChars = options.overlapChars ?? DEFAULT_OVERLAP_CHARS;

  const clean = (typeof text === "string" ? text : "").replace(/\r\n/g, "\n").trim();
  if (!clean) return [];

  // Short documents fit in a single chunk
  if (clean.length <= maxChars) {
    return [clean];
  }

  // Split on markdown structural boundaries: section headers (#, ##, ###), horizontal rules, or double newlines
  const rawBlocks = clean
    .split(/(?=\n#{1,4}\s|\n---\n|\n\n)/g)
    .map((b) => b.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let currentChunk = "";
  let currentHeading = "";

  for (const block of rawBlocks) {
    const headingMatch = block.match(/^(#{1,4}\s+[^\n]+)/);
    if (headingMatch && headingMatch[1]) {
      currentHeading = headingMatch[1].trim();
    }

    // If an isolated block exceeds maxChars, split it by sentence boundaries
    if (block.length > maxChars) {
      if (currentChunk.trim().length >= minChars) {
        chunks.push(currentChunk.trim());
        const tail = currentChunk.slice(-overlapChars).trim();
        currentChunk = tail
          ? currentHeading && !tail.includes(currentHeading)
            ? `${currentHeading}\n\n${tail}`
            : tail
          : "";
      }

      const sentences = block
        .split(/(?<=[.?!])\s+/g)
        .map((s) => s.trim())
        .filter(Boolean);

      for (const sentence of sentences) {
        if ((currentChunk + " " + sentence).trim().length > maxChars) {
          if (currentChunk.trim()) {
            chunks.push(currentChunk.trim());
            const availableOverlap = Math.max(0, maxChars - sentence.length - 1);
            const overlapLen = Math.min(overlapChars, availableOverlap);
            const tail = overlapLen > 10 ? currentChunk.slice(-overlapLen).trim() : "";
            currentChunk = tail ? `${tail} ${sentence}` : sentence;
          } else {
            chunks.push(sentence.slice(0, maxChars));
            currentChunk = sentence.slice(maxChars - overlapChars);
          }
        } else {
          currentChunk = currentChunk ? `${currentChunk} ${sentence}` : sentence;
        }
      }
      continue;
    }

    const candidate = currentChunk ? `${currentChunk}\n\n${block}` : block;
    if (candidate.length <= maxChars) {
      currentChunk = candidate;
    } else {
      if (currentChunk.trim().length >= minChars) {
        chunks.push(currentChunk.trim());
        const availableOverlap = Math.max(0, maxChars - block.length - 2);
        const overlapLen = Math.min(overlapChars, availableOverlap);
        const tail = overlapLen > 20 ? currentChunk.slice(-overlapLen).trim() : "";
        currentChunk = tail ? `${tail}\n\n${block}` : block;
      } else {
        if (currentChunk.trim()) {
          chunks.push(currentChunk.trim());
        }
        currentChunk = block;
      }
    }
  }

  if (currentChunk.trim()) {
    if (currentChunk.trim().length < minChars && chunks.length > 0) {
      const lastIdx = chunks.length - 1;
      const lastChunk = chunks[lastIdx]!;
      if ((lastChunk + "\n\n" + currentChunk.trim()).length <= maxChars) {
        chunks[lastIdx] = (lastChunk + "\n\n" + currentChunk.trim()).trim();
      } else {
        const needed = minChars - currentChunk.trim().length;
        const availableOverlap = Math.max(0, maxChars - currentChunk.trim().length - 2);
        const overlapLen = Math.min(Math.max(overlapChars, needed), availableOverlap);
        const tail = overlapLen > 20 ? lastChunk.slice(-overlapLen).trim() : "";
        if (tail) {
          chunks.push(`${tail}\n\n${currentChunk.trim()}`.trim());
        } else {
          chunks.push(currentChunk.trim());
        }
      }
    } else {
      chunks.push(currentChunk.trim());
    }
  }

  return chunks.map((c) => (c.length > maxChars ? c.slice(0, maxChars).trim() : c));
}

// ---------------------------------------------------------------------------
// 3. Platform Governance Seed Documents
// ---------------------------------------------------------------------------

export const GOVERNANCE_SEED_DOCUMENTS: readonly GovernanceDocumentInput[] = [
  {
    title: "Platform Clinic Verification Policy & Reverification Guidelines",
    sourceKey: "governance/clinic-verification-policy",
    domain: "CONFIDENTIAL",
    content: `# Platform Clinic Verification Policy & Reverification Guidelines

## 1. Initial Verification Workflow & Operational Gate
The platform enforces a mandatory compliance and credential verification workflow for every newly registered clinic before operational capabilities are unlocked.
Until a clinic achieves verified status (clinic_is_operational = true), the clinic owner is restricted to the verification onboarding interface (ownerGateRedirect). All clinical workflows—including appointment scheduling, patient registrations, consultations, and billing generation—are completely disabled via database Row Level Security (RLS) policies.

### Required Documentation for Initial Onboarding
Every clinic submission must provide verified digital copies of the following mandatory statutory instruments:
1. Clinical Establishment Registration Certificate: Issued by the competent State Health Authority or Municipal Health Directorate certifying compliance with local healthcare establishment standards.
2. Medical Council Registration of Director / Chief Medical Officer: Current registration certificate with the State Medical Council or National Medical Commission confirming active medical license in good standing.
3. Owner Identification Proof: Government-issued photo identification (PAN Card, Aadhaar, or Passport) corresponding to the primary clinic owner profile.
4. Local Authority NOC / Municipal Health Trade License: Valid premises license certifying sanitation, fire safety, and zoning compliance for clinical practice.

### Verification Lifecycle States
- DRAFT / PENDING_SUBMISSION: Initial clinic record created via create_first_clinic. The clinic owner may upload required documentation and edit clinic metadata.
- PENDING_REVIEW: The clinic owner submits the verification dossier via submit_clinic_verification. The submission transitions into the Super Admin verification queue.
- UNDER_REVIEW: A Platform Super Admin has initiated forensic document validation against state registries.
- APPROVED: All credentials have been verified. The clinic status transitions to VERIFIED and clinic_is_operational is set to true. Full clinical workflows are unlocked.
- REJECTED: The submission fails verification due to invalid, expired, or fraudulent documentation.

---

## 2. Forensic Review Standards & Rejection Criteria
Platform Super Admins are legally required to perform strict verification checks before approving any clinic establishment on the platform.

### Approval Requirements
- The registered name of the clinic establishment must match the legal entity listed on the Municipal Health Trade License.
- The Medical Council registration of the Chief Medical Officer must be verified directly against the active database of the State Medical Council.
- The primary clinic owner must not have an active suspension or revocation on any existing or previously registered clinic.

### Rejection Rationale
A verification request must be rejected under any of the following conditions:
- Submission of expired, illegible, or redacted regulatory certificates.
- Discrepancy between the owner's legal identity and medical license credentials without a registered corporate power of attorney.
- Failure of premises fire safety or biomedical waste handling authorization.
- Suspected document alteration or fraudulent registration numbers.

When rejecting a submission, the Platform Super Admin must record a formal rejection reason via review_clinic_verification. This reason is logged in verification_events and the immutable audit_logs table. The clinic owner receives an authenticated notification with remediation guidance.

---

## 3. Mandatory 6-Month Periodic Reverification Schedule
To ensure continuous compliance with healthcare regulations, all operational clinics are subject to mandatory periodic reverification every six calendar months from their last approved verification date.

### Automated Reverification Engine
- Hourly Cron Job: An automated pg_cron worker (private.run_reverification_maintenance) executes hourly to check reverification deadlines across all operational clinics.
- 30-Day Advance Warning: Clinics reaching within 30 days of their 6-month deadline receive an automated compliance notification prompting document updates.
- 7-Day Urgent Deadline Notice: Clinics with 7 days remaining receive high-priority alerts across owner dashboards and authenticated email notifications.
- Automatic Expiration & Suspension: If the reverification deadline elapses without approval, private.run_reverification_maintenance automatically suspends the clinic, setting is_operational = false. Resubmission does not immediately lift suspension; full Super Admin re-approval is required.

### Mid-Cycle Document Updates
If a clinic renews a license or updates operational details mid-cycle:
- Updates must be submitted via submit_document_update, preserving old and new document paths in clinic_document_updates.
- Super Admins review changes via review_document_update.
- Approved document replacements update registry links without resetting the 6-month reverification deadline or disrupting active operational status, provided the reverification cycle is not currently open.`,
  },
  {
    title: "Platform Compliance Rules, Security Boundaries & RBAC Enforcement",
    sourceKey: "governance/platform-compliance-rules",
    domain: "CONFIDENTIAL",
    content: `# Platform Compliance Rules, Security Boundaries & RBAC Enforcement

## 1. Multi-Tenant Architecture & Data Isolation Boundaries
CareFlow Clinic AI operates a strict multi-tenant architecture where individual healthcare clinics operate in logically isolated environments enforced by PostgreSQL Row Level Security (RLS).

### PostgreSQL RLS Security Boundaries
- Strict Clinic Isolation: Every table containing clinical data (patients, appointments, consultations, vitals, prescriptions, invoices, inventory) includes a mandatory clinic_id foreign key.
- Tenant Context Verification: Queries resolve access solely through the caller's verified clinic memberships in clinic_members. A stored clinic identifier is only honored if it matches an active membership record for the authenticated user session (auth.uid()).
- Defensive Default Deny: The database default denies all table access to anon and authenticated roles. Access is granted only via explicit security definer functions and strictly scoped RLS policies.
- Private Schema Protection: Internal database logic, security triggers, and cron maintenance routines reside inside the private schema. Public, anon, and authenticated roles are revoked from executing or inspecting functions in the private schema.

### Vector Knowledge Base Domain Segregation
Vector embeddings and knowledge chunks are physically segregated into three isolated tables rather than a single unified table with filtering:
1. rag.shared_chunks: Public, non-confidential platform documentation, clinical best practice guidelines, and system user manuals. Accessible to all authenticated platform users upon document approval.
2. rag.clinic_chunks: Proprietary clinic documents, internal standard operating procedures, and clinic-specific clinical guidelines. Strictly isolated by clinic_id. Platform Super Admins and other clinics cannot query or inspect these records.
3. rag.confidential_chunks: High-security platform governance policies, verification playbooks, subscription tier enforcement limits, and audit protocols. Strictly restricted to verified Platform Super Admins.

---

## 2. Role-Based Access Control (RBAC) Hierarchy
Platform access control follows the principle of least privilege, categorizing user sessions into explicit role personas.

### Platform Super Admin (PLATFORM_ADMIN)
- Scope & Responsibilities: Platform governance, regulatory compliance oversight, manual clinic verification review, subscription management, security audits, and system health telemetry.
- Data Boundary: Platform Admins have unmetered access to confidential governance RAG queries (adminRagSearch). Platform Admins are strictly forbidden from accessing patient medical records, clinical notes, or proprietary clinic RAG stores.

### Clinic Owner (OWNER)
- Scope & Responsibilities: Clinic establishment configuration, staff invitation and role assignment, operational verification submissions, subscription management, and billing administration.
- Data Boundary: Full control over clinic administrative data within their assigned clinic scope. Restricted from accessing other clinics or platform-level confidential stores.

### Doctor (DOCTOR)
- Scope & Responsibilities: Clinical care delivery, patient consultations, vital signs logging, electronic prescription authoring, and clinical history summarization.
- Data Boundary: Access to patient clinical records within their assigned clinic. Can execute metered clinical AI searches (doctorPatientRagSearch) combining patient records with approved clinical knowledge.

### Receptionist / Front-Desk Staff (STAFF)
- Scope & Responsibilities: Patient intake, demographic registration, appointment scheduling, queue management, and billing collection.
- Data Boundary: Limited to administrative patient records and billing invoices. Cannot edit clinical consultation notes or access confidential platform documents.

### Patient (PATIENT)
- Scope & Responsibilities: Self-service appointment booking, viewing verified personal consultations and prescriptions, and reviewing billing invoices.
- Data Boundary: Strictly confined to their own individual patient records linked via authenticated user ID.

---

## 3. System Audit Logging & Immutable Compliance
Regulatory compliance mandates comprehensive and tamper-proof auditing of all sensitive transactions and administrative interventions.

### Trigger-Based Atomic Auditing
- Immutable Audit Trail: All audit entries are recorded in public.audit_logs. Database triggers prevent deletion, update, or truncation of audit rows.
- Demographic PII Leak Protection: When patient records are updated, the database trigger records only the names of modified columns (e.g., ["phone_number", "home_address"]) rather than prior or new values, preventing secondary PII leakage into audit logs.
- Administrative Action Recording: Every Super Admin action (admin_clinic_action, rag_review_document, clinic verification review) writes an audited record capturing the admin's user ID, target entity ID, action type, timestamp, and structured metadata.
- Clinic Activity Synthesis: Historical clinic events merge verification milestones from verification_events with operational entries from audit_logs, providing an unbroken audit timeline for compliance certification.`,
  },
  {
    title: "Platform Subscription Tier Limits, AI Quotas & Throttling Rules",
    sourceKey: "governance/subscription-tier-limits",
    domain: "CONFIDENTIAL",
    content: `# Platform Subscription Tier Limits, AI Quotas & Throttling Rules

## 1. Subscription Tier Specifications
CareFlow Clinic AI provides tiered service plans tailored to different scales of healthcare delivery. Each tier defines specific operational capacities, seat limits, and AI credit allowances.

### Starter Plan
- Target Organization: Solo general practitioners, independent consultants, and single-room clinics.
- Clinic Scoping: Strictly single clinic instance (multi_clinic = false). Cannot create additional clinics or link branches.
- User Limits: 1 Clinic Owner seat, 1 Doctor seat, 1 Staff seat.
- Feature Set: Basic appointment calendar, digital patient intake, standard prescription printing, and patient invoice generation.
- AI Quota: 0 monthly AI credits. Clinical AI assistant, RAG search, and automated patient summaries are disabled.

### Professional Plan
- Target Organization: Small to medium-sized outpatient clinics and specialized polyclinics.
- Clinic Scoping: Single clinic instance.
- User Limits: 1 Clinic Owner, up to 5 Doctor seats, up to 10 Staff seats.
- Feature Set: Advanced appointment queueing, automated patient attendance tracking, clinic analytics reporting, and inventory management.
- AI Quota: 500 AI credits per billing cycle. Unlocks Doctor Patient RAG queries, medical history summarization, and consultation note drafting.

### Max AI Plan
- Target Organization: Multi-specialty polyclinics, hospital networks, and multi-branch healthcare enterprises.
- Clinic Scoping: Multi-clinic enabled (multi_clinic = true). Allows primary clinic owner to provision and administer additional branches under a unified billing mandate via create_additional_clinic.
- User Limits: Unlimited Doctor seats, Staff seats, and administrative accounts across all branches.
- Feature Set: Multi-branch appointment routing, consolidated financial reporting, high-performance RAG knowledge search across branches, and priority customer support.
- AI Quota: 2,500 AI credits per billing cycle per clinic cluster, with automated top-up capabilities and priority low-latency AI inference routing.

---

## 2. Mandated Trials & Payment Integrity Architecture
Subscription lifecycle management adheres to strict cryptographic verification and webhook deduplication standards.

### 21-Day Mandated Trial Lifecycle
- Mandate Initialization: When an eligible clinic owner activates a trial, begin_mandated_trial records a PENDING_PAYMENT subscription state.
- Statutory Mandate Authorization: A Razorpay e-mandate authentication payment is initiated by the user.
- Webhook Source of Truth: The trial officially begins only when the platform receives a cryptographically signed subscription.authenticated webhook at /api/public/razorpay-webhook.
- Trial Consumption Record: The webhook handler invokes confirm_trial_mandate, writing an immutable entry into the advisory-locked trial_consumptions table. This record is unique per owner, clinic, and registration key, ensuring trial abuse or re-activation is permanently blocked even if subscriptions are cancelled.
- Untrusted Browser Callbacks: Client-side checkout success callbacks only verify signature formatting; they cannot transition subscription status to ACTIVE.

### Subscription Upgrades & Superseding Logic
- Plan transitions (e.g., upgrading from Professional to Max AI) lock the target subscription row using Postgres advisory locks.
- A verified webhook activation supersedes any previous open plan, ensuring clinics never maintain duplicate or overlapping active subscriptions.

---

## 3. AI Credit Quotas, Metering & Throttling Enforcement
Platform AI capabilities are protected by server-side metering gates that enforce credit limits and guarantee multi-tenant fair use.

### Metered AI Execution (meteredAi)
- Every server-side AI function (consultation assistant, patient history summary, Doctor Patient RAG) must execute through the meteredAi higher-order wrapper.
- Prior to dispatching requests to Gemini models, meteredAi calls ai_reserve_credit_as to atomically reserve and deduct required credits from the clinic's monthly balance.
- If the clinic balance is insufficient, the transaction fails immediately with AI_CREDITS_EXHAUSTED. Hiding UI buttons in client applications is considered cosmetic; the server function strictly enforces quota rules.

### Throttling & Rate-Limiting Protection
- Requests are monitored for burst anomalies. If a clinic exceeds 60 requests per minute, subsequent requests receive AI_RATE_LIMITED HTTP 429 backoff signals.
- In the event of upstream model unavailability or timeout, reserved credits are automatically restored via compensating database transactions.

### Platform Super Admin Unmetered Exemption
- Platform Super Admins querying confidential governance documentation (adminRagSearch) operate completely unmetered.
- Platform Admin accounts do not possess clinic subscriptions and never consume, reserve, or decrement any clinic's credit balance.`,
  },
  {
    title: "Platform System Audit Guidelines & Verification Protocols",
    sourceKey: "governance/system-audit-guidelines",
    domain: "CONFIDENTIAL",
    content: `# Platform System Audit Guidelines & Verification Protocols

## 1. System Audit Framework & Forensic Logging
CareFlow Clinic AI maintains an auditable record of all security-sensitive actions and administrative operations to ensure compliance with healthcare information privacy regulations and forensic audit standards.

### Core Audit Principles
- Completeness: All identity modifications, role changes, verification decisions, clinic suspensions, and document updates generate immediate audit log entries.
- Immutability: Audit log entries in public.audit_logs and verification_events cannot be edited, rolled back, or deleted.
- Traceability: Every entry captures the authenticated user ID (auth.uid()), target entity ID, entity type, clinic ID (where applicable), and action classification.
- Privacy by Design: Sensitive medical data, patient identity values, passwords, and API keys are never persisted in audit log payloads. Only changed metadata or field identifiers are tracked.

---

## 2. Platform Admin Forensic Review Protocols
When investigating potential security incidents or conducting regulatory audits, Platform Super Admins follow standardized inspection procedures:
1. Clinic Operational History: Retrieve chronologically merged events from verification_events and audit_logs using getMergedClinicActivity.
2. Access Anomaly Detection: Filter audit records for unauthorized role escalation attempts, rejected RAG queries, or failed biometric/e-mandate authentications.
3. Suspension & Revocation Audit: Verify that all clinic suspension or reinstatement actions recorded by admin_clinic_action include justified administrative commentary and appropriate regulatory cause.
4. Knowledge Store Integrity: Review RAG knowledge review records (rag_review_document) to verify that newly indexed documents were audited before transition to APPROVED status.`,
  },
];

/**
 * Loads platform governance documents from disk if available in src/content/governance/,
 * falling back to in-memory static seeds.
 */
export function loadGovernanceSeedDocuments(dirPath?: string): GovernanceDocumentInput[] {
  try {
    const targetDir =
      dirPath ??
      path.resolve(process.cwd(), "src/content/governance");

    if (fs.existsSync(targetDir)) {
      const files = fs.readdirSync(targetDir).filter((f) => f.endsWith(".md"));
      if (files.length > 0) {
        return files.map((file) => {
          const fullPath = path.join(targetDir, file);
          const raw = fs.readFileSync(fullPath, "utf-8");
          const sourceKey = `governance/${file.replace(/\.md$/, "")}`;
          const titleMatch = raw.match(/^#\s+(.+)$/m);
          const title = titleMatch?.[1]?.trim() ?? file.replace(/\.md$/, "").replace(/-/g, " ");
          return {
            title,
            sourceKey,
            content: raw,
            domain: "CONFIDENTIAL",
          };
        });
      }
    }
  } catch {
    // Fall back cleanly to static seeds in constrained runtimes
  }
  return [...GOVERNANCE_SEED_DOCUMENTS];
}

// ---------------------------------------------------------------------------
// 4. Ingestion Handler Engine
// ---------------------------------------------------------------------------

/**
 * Chunks, embeds, and indexes a single platform governance Markdown document
 * into rag.documents and rag.confidential_chunks.
 * Strictly enforces 3072-dimension vectors and sets approval_status to 'APPROVED'.
 */
export async function ingestGovernanceDocument(
  db: Rpc,
  doc: GovernanceDocumentInput,
  options?: IngestOptions
): Promise<IngestResult> {
  if (!doc || typeof doc !== "object") {
    throw new Error("INVALID_INPUT");
  }

  const title = typeof doc.title === "string" ? doc.title.trim() : "";
  const sourceKey = typeof doc.sourceKey === "string" ? doc.sourceKey.trim() : "";
  const content = typeof doc.content === "string" ? doc.content.trim() : "";

  if (!title || !sourceKey || !content) {
    throw new Error("INVALID_INPUT");
  }

  // Governance documents belong exclusively to CONFIDENTIAL domain
  if (doc.domain !== undefined && doc.domain !== "CONFIDENTIAL") {
    throw new Error("INVALID_CLASSIFICATION");
  }

  // 1. Semantic Chunking
  const chunks = chunkMarkdown(content, options?.chunkOptions);
  if (!chunks.length || chunks.length > 500) {
    throw new Error("INVALID_INPUT");
  }

  // 2. Vector Embeddings (enforce strict 3072-dimension Gemini vectors)
  const embedFn = options?.embed ?? embedTexts;
  const vectors = await embedPassages(chunks, embedFn);

  if (vectors.length !== chunks.length) {
    throw new Error("AI_UNAVAILABLE");
  }

  for (const v of vectors) {
    if (!v || v.length !== EMBEDDING_DIMS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error("AI_UNAVAILABLE");
    }
  }

  // 3. Atomically upsert master record into rag.documents and chunks into rag.confidential_chunks
  const { data: upsertData, error: upsertError } = await db.rpc("rag_upsert_document", {
    p_domain: "CONFIDENTIAL",
    p_clinic: null,
    p_source_key: sourceKey,
    p_title: title,
    p_chunks: chunks.map((c, i) => ({
      content: c,
      embedding: toVec(vectors[i] ?? []),
    })),
  });

  if (upsertError || !upsertData) {
    const msg =
      typeof upsertError === "object" && upsertError && "message" in upsertError
        ? String((upsertError as { message?: unknown }).message)
        : "NOT_AUTHORISED";
    throw new Error(msg || "NOT_AUTHORISED");
  }

  const documentId = String(upsertData);

  // 4. Mark document as APPROVED via audited review RPC
  const { error: reviewError } = await db.rpc("rag_review_document", {
    p_document: documentId,
    p_status: "APPROVED",
  });

  if (reviewError) {
    const msg =
      typeof reviewError === "object" && reviewError && "message" in reviewError
        ? String((reviewError as { message?: unknown }).message)
        : "NOT_AUTHORISED";
    throw new Error(msg || "NOT_AUTHORISED");
  }

  return {
    documentId,
    title,
    sourceKey,
    domain: "CONFIDENTIAL",
    approvalStatus: "APPROVED",
    chunkCount: chunks.length,
    chunks: chunks.map((c, i) => ({
      chunkIndex: i,
      content: c,
      embedding: vectors[i] ?? [],
    })),
  };
}

/**
 * Ingests all seeded platform governance documents into the CONFIDENTIAL vector store.
 */
export async function ingestAllGovernanceDocs(
  db: Rpc,
  options?: IngestAllOptions
): Promise<IngestResult[]> {
  const docs = options?.documents ?? loadGovernanceSeedDocuments();
  if (!Array.isArray(docs) || docs.length === 0) {
    throw new Error("INVALID_INPUT");
  }

  const results: IngestResult[] = [];
  for (const doc of docs) {
    const res = await ingestGovernanceDocument(db, doc, options);
    results.push(res);
  }

  return results;
}
