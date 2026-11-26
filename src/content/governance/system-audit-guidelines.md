# Platform System Audit Guidelines & Verification Protocols

## 1. System Audit Framework & Forensic Logging
CareFlow Clinic AI maintains an auditable record of all security-sensitive actions and administrative operations to ensure compliance with healthcare information privacy regulations and forensic audit standards.

### Core Audit Principles
- **Completeness**: All identity modifications, role changes, verification decisions, clinic suspensions, and document updates generate immediate audit log entries.
- **Immutability**: Audit log entries in `public.audit_logs` and `verification_events` cannot be edited, rolled back, or deleted.
- **Traceability**: Every entry captures the authenticated user ID (`auth.uid()`), target entity ID, entity type, clinic ID (where applicable), and action classification.
- **Privacy by Design**: Sensitive medical data, patient identity values, passwords, and API keys are never persisted in audit log payloads. Only changed metadata or field identifiers are tracked.

---

## 2. Platform Admin Forensic Review Protocols
When investigating potential security incidents or conducting regulatory audits, Platform Super Admins follow standardized inspection procedures:
1. **Clinic Operational History**: Retrieve chronologically merged events from `verification_events` and `audit_logs` using `getMergedClinicActivity`.
2. **Access Anomaly Detection**: Filter audit records for unauthorized role escalation attempts, rejected RAG queries, or failed biometric/e-mandate authentications.
3. **Suspension & Revocation Audit**: Verify that all clinic suspension or reinstatement actions recorded by `admin_clinic_action` include justified administrative commentary and appropriate regulatory cause.
4. **Knowledge Store Integrity**: Review RAG knowledge review records (`rag_review_document`) to verify that newly indexed documents were audited before transition to `APPROVED` status.

