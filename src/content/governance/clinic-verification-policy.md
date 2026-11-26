# Platform Clinic Verification Policy & Reverification Guidelines

## 1. Initial Verification Workflow & Operational Gate
The platform enforces a mandatory compliance and credential verification workflow for every newly registered clinic before operational capabilities are unlocked.
Until a clinic achieves verified status (`clinic_is_operational = true`), the clinic owner is restricted to the verification onboarding interface (`ownerGateRedirect`). All clinical workflows—including appointment scheduling, patient registrations, consultations, and billing generation—are completely disabled via database Row Level Security (RLS) policies.

### Required Documentation for Initial Onboarding
Every clinic submission must provide verified digital copies of the following mandatory statutory instruments:
1. **Clinical Establishment Registration Certificate**: Issued by the competent State Health Authority or Municipal Health Directorate certifying compliance with local healthcare establishment standards.
2. **Medical Council Registration of Director / Chief Medical Officer**: Current registration certificate with the State Medical Council or National Medical Commission confirming active medical license in good standing.
3. **Owner Identification Proof**: Government-issued photo identification (PAN Card, Aadhaar, or Passport) corresponding to the primary clinic owner profile.
4. **Local Authority NOC / Municipal Health Trade License**: Valid premises license certifying sanitation, fire safety, and zoning compliance for clinical practice.

### Verification Lifecycle States
- **DRAFT / PENDING_SUBMISSION**: Initial clinic record created via `create_first_clinic`. The clinic owner may upload required documentation and edit clinic metadata.
- **PENDING_REVIEW**: The clinic owner submits the verification dossier via `submit_clinic_verification`. The submission transitions into the Super Admin verification queue.
- **UNDER_REVIEW**: A Platform Super Admin has initiated forensic document validation against state registries.
- **APPROVED**: All credentials have been verified. The clinic status transitions to `VERIFIED` and `clinic_is_operational` is set to `true`. Full clinical workflows are unlocked.
- **REJECTED**: The submission fails verification due to invalid, expired, or fraudulent documentation.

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

When rejecting a submission, the Platform Super Admin must record a formal rejection reason via `review_clinic_verification`. This reason is logged in `verification_events` and the immutable `audit_logs` table. The clinic owner receives an authenticated notification with remediation guidance.

---

## 3. Mandatory 6-Month Periodic Reverification Schedule
To ensure continuous compliance with healthcare regulations, all operational clinics are subject to mandatory periodic reverification every six calendar months from their last approved verification date.

### Automated Reverification Engine
- **Hourly Cron Job**: An automated pg_cron worker (`private.run_reverification_maintenance`) executes hourly to check reverification deadlines across all operational clinics.
- **30-Day Advance Warning**: Clinics reaching within 30 days of their 6-month deadline receive an automated compliance notification prompting document updates.
- **7-Day Urgent Deadline Notice**: Clinics with 7 days remaining receive high-priority alerts across owner dashboards and authenticated email notifications.
- **Automatic Expiration & Suspension**: If the reverification deadline elapses without approval, `private.run_reverification_maintenance` automatically suspends the clinic, setting `is_operational = false`. Resubmission does not immediately lift suspension; full Super Admin re-approval is required.

### Mid-Cycle Document Updates
If a clinic renews a license or updates operational details mid-cycle:
- Updates must be submitted via `submit_document_update`, preserving old and new document paths in `clinic_document_updates`.
- Super Admins review changes via `review_document_update`.
- Approved document replacements update registry links without resetting the 6-month reverification deadline or disrupting active operational status, provided the reverification cycle is not currently open.

