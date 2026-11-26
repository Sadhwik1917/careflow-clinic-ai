# Platform Compliance Rules, Security Boundaries & RBAC Enforcement

## 1. Multi-Tenant Architecture & Data Isolation Boundaries
CareFlow Clinic AI operates a strict multi-tenant architecture where individual healthcare clinics operate in logically isolated environments enforced by PostgreSQL Row Level Security (RLS).

### PostgreSQL RLS Security Boundaries
- **Strict Clinic Isolation**: Every table containing clinical data (`patients`, `appointments`, `consultations`, `vitals`, `prescriptions`, `invoices`, `inventory`) includes a mandatory `clinic_id` foreign key.
- **Tenant Context Verification**: Queries resolve access solely through the caller's verified clinic memberships in `clinic_members`. A stored clinic identifier is only honored if it matches an active membership record for the authenticated user session (`auth.uid()`).
- **Defensive Default Deny**: The database default denies all table access to anon and authenticated roles. Access is granted only via explicit security definer functions and strictly scoped RLS policies.
- **Private Schema Protection**: Internal database logic, security triggers, and cron maintenance routines reside inside the `private` schema. Public, anon, and authenticated roles are revoked from executing or inspecting functions in the `private` schema.

### Vector Knowledge Base Domain Segregation
Vector embeddings and knowledge chunks are physically segregated into three isolated tables rather than a single unified table with filtering:
1. `rag.shared_chunks`: Public, non-confidential platform documentation, clinical best practice guidelines, and system user manuals. Accessible to all authenticated platform users upon document approval.
2. `rag.clinic_chunks`: Proprietary clinic documents, internal standard operating procedures, and clinic-specific clinical guidelines. Strictly isolated by `clinic_id`. Platform Super Admins and other clinics cannot query or inspect these records.
3. `rag.confidential_chunks`: High-security platform governance policies, verification playbooks, subscription tier enforcement limits, and audit protocols. Strictly restricted to verified Platform Super Admins.

---

## 2. Role-Based Access Control (RBAC) Hierarchy
Platform access control follows the principle of least privilege, categorizing user sessions into explicit role personas.

### Platform Super Admin (`PLATFORM_ADMIN`)
- **Scope & Responsibilities**: Platform governance, regulatory compliance oversight, manual clinic verification review, subscription management, security audits, and system health telemetry.
- **Data Boundary**: Platform Admins have unmetered access to confidential governance RAG queries (`adminRagSearch`). Platform Admins are strictly forbidden from accessing patient medical records, clinical notes, or proprietary clinic RAG stores.

### Clinic Owner (`OWNER`)
- **Scope & Responsibilities**: Clinic establishment configuration, staff invitation and role assignment, operational verification submissions, subscription management, and billing administration.
- **Data Boundary**: Full control over clinic administrative data within their assigned clinic scope. Restricted from accessing other clinics or platform-level confidential stores.

### Doctor (`DOCTOR`)
- **Scope & Responsibilities**: Clinical care delivery, patient consultations, vital signs logging, electronic prescription authoring, and clinical history summarization.
- **Data Boundary**: Access to patient clinical records within their assigned clinic. Can execute metered clinical AI searches (`doctorPatientRagSearch`) combining patient records with approved clinical knowledge.

### Receptionist / Front-Desk Staff (`STAFF`)
- **Scope & Responsibilities**: Patient intake, demographic registration, appointment scheduling, queue management, and billing collection.
- **Data Boundary**: Limited to administrative patient records and billing invoices. Cannot edit clinical consultation notes or access confidential platform documents.

### Patient (`PATIENT`)
- **Scope & Responsibilities**: Self-service appointment booking, viewing verified personal consultations and prescriptions, and reviewing billing invoices.
- **Data Boundary**: Strictly confined to their own individual patient records linked via authenticated user ID.

---

## 3. System Audit Logging & Immutable Compliance
Regulatory compliance mandates comprehensive and tamper-proof auditing of all sensitive transactions and administrative interventions.

### Trigger-Based Atomic Auditing
- **Immutable Audit Trail**: All audit entries are recorded in `public.audit_logs`. Database triggers prevent deletion, update, or truncation of audit rows.
- **Demographic PII Leak Protection**: When patient records are updated, the database trigger records only the names of modified columns (e.g., `["phone_number", "home_address"]`) rather than prior or new values, preventing secondary PII leakage into audit logs.
- **Administrative Action Recording**: Every Super Admin action (`admin_clinic_action`, `rag_review_document`, clinic verification review) writes an audited record capturing the admin's user ID, target entity ID, action type, timestamp, and structured metadata.
- **Clinic Activity Synthesis**: Historical clinic events merge verification milestones from `verification_events` with operational entries from `audit_logs`, providing an unbroken audit timeline for compliance certification.

