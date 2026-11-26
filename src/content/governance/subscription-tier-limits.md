# Platform Subscription Tier Limits, AI Quotas & Throttling Rules

## 1. Subscription Tier Specifications
CareFlow Clinic AI provides tiered service plans tailored to different scales of healthcare delivery. Each tier defines specific operational capacities, seat limits, and AI credit allowances.

### Starter Plan
- **Target Organization**: Solo general practitioners, independent consultants, and single-room clinics.
- **Clinic Scoping**: Strictly single clinic instance (`multi_clinic = false`). Cannot create additional clinics or link branches.
- **User Limits**: 1 Clinic Owner seat, 1 Doctor seat, 1 Staff seat.
- **Feature Set**: Basic appointment calendar, digital patient intake, standard prescription printing, and patient invoice generation.
- **AI Quota**: 0 monthly AI credits. Clinical AI assistant, RAG search, and automated patient summaries are disabled.

### Professional Plan
- **Target Organization**: Small to medium-sized outpatient clinics and specialized polyclinics.
- **Clinic Scoping**: Single clinic instance.
- **User Limits**: 1 Clinic Owner, up to 5 Doctor seats, up to 10 Staff seats.
- **Feature Set**: Advanced appointment queueing, automated patient attendance tracking, clinic analytics reporting, and inventory management.
- **AI Quota**: 500 AI credits per billing cycle. Unlocks Doctor Patient RAG queries, medical history summarization, and consultation note drafting.

### Max AI Plan
- **Target Organization**: Multi-specialty polyclinics, hospital networks, and multi-branch healthcare enterprises.
- **Clinic Scoping**: Multi-clinic enabled (`multi_clinic = true`). Allows primary clinic owner to provision and administer additional branches under a unified billing mandate via `create_additional_clinic`.
- **User Limits**: Unlimited Doctor seats, Staff seats, and administrative accounts across all branches.
- **Feature Set**: Multi-branch appointment routing, consolidated financial reporting, high-performance RAG knowledge search across branches, and priority customer support.
- **AI Quota**: 2,500 AI credits per billing cycle per clinic cluster, with automated top-up capabilities and priority low-latency AI inference routing.

---

## 2. Mandated Trials & Payment Integrity Architecture
Subscription lifecycle management adheres to strict cryptographic verification and webhook deduplication standards.

### 21-Day Mandated Trial Lifecycle
- **Mandate Initialization**: When an eligible clinic owner activates a trial, `begin_mandated_trial` records a `PENDING_PAYMENT` subscription state.
- **Statutory Mandate Authorization**: A Razorpay e-mandate authentication payment is initiated by the user.
- **Webhook Source of Truth**: The trial officially begins only when the platform receives a cryptographically signed `subscription.authenticated` webhook at `/api/public/razorpay-webhook`.
- **Trial Consumption Record**: The webhook handler invokes `confirm_trial_mandate`, writing an immutable entry into the advisory-locked `trial_consumptions` table. This record is unique per owner, clinic, and registration key, ensuring trial abuse or re-activation is permanently blocked even if subscriptions are cancelled.
- **Untrusted Browser Callbacks**: Client-side checkout success callbacks only verify signature formatting; they cannot transition subscription status to `ACTIVE`.

### Subscription Upgrades & Superseding Logic
- Plan transitions (e.g., upgrading from Professional to Max AI) lock the target subscription row using Postgres advisory locks.
- A verified webhook activation supersedes any previous open plan, ensuring clinics never maintain duplicate or overlapping active subscriptions.

---

## 3. AI Credit Quotas, Metering & Throttling Enforcement
Platform AI capabilities are protected by server-side metering gates that enforce credit limits and guarantee multi-tenant fair use.

### Metered AI Execution (`meteredAi`)
- Every server-side AI function (consultation assistant, patient history summary, Doctor Patient RAG) must execute through the `meteredAi` higher-order wrapper.
- Prior to dispatching requests to Gemini models, `meteredAi` calls `ai_reserve_credit_as` to atomically reserve and deduct required credits from the clinic's monthly balance.
- If the clinic balance is insufficient, the transaction fails immediately with `AI_CREDITS_EXHAUSTED`. Hiding UI buttons in client applications is considered cosmetic; the server function strictly enforces quota rules.

### Throttling & Rate-Limiting Protection
- Requests are monitored for burst anomalies. If a clinic exceeds 60 requests per minute, subsequent requests receive `AI_RATE_LIMITED` HTTP 429 backoff signals.
- In the event of upstream model unavailability or timeout, reserved credits are automatically restored via compensating database transactions.

### Platform Super Admin Unmetered Exemption
- Platform Super Admins querying confidential governance documentation (`adminRagSearch`) operate completely unmetered.
- Platform Admin accounts do not possess clinic subscriptions and never consume, reserve, or decrement any clinic's credit balance.

