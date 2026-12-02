# D1 migrations (initial schema for a NEW standalone application)

## 0029: bounded AI and Cron diagnostics (2026-12-02)

`0029_ai_diagnostics.sql` follows `0028_document_translation_jobs.sql`. It adds
four nullable/defaulted diagnostic columns to existing AI jobs and two operational
tables in **the existing document-assistant D1 only**. It does not modify user
documents, existing analysis results, provider quotas, R2 or Cron configuration.
Check the live schema and migration ledger and capture a Time Travel bookmark
before applying this migration once; deploy the matching Worker afterwards.
The old Worker remains compatible with the additive schema during rollout.

`ai_inference_attempts` contains generated opaque correlation IDs, fixed model
names, request/retry origins, attempt number, safe result categories, durations
and provider-reported token counts. It contains no document/user identifier,
source hash, prompt, response, document text or raw provider error. Records expire
after 30 days. `ai_cron_daily` stores one row per UTC day with arrival, completion
and caught-failure masks for the existing five-minute schedule; 30 UTC dates are
retained. Missing bits are missing evidence, not proof of an execution failure.

See [AI operations and rollout](../docs/ai-operations-20261202.md) for exact
read-only weekly queries, bounded write overhead and late-success fencing.

## Historical migration notes

Order: `0001_init.sql`, `0002_indexes.sql`, `0003_password_auth.sql`, `0004_organize.sql`, `0005_single_household.sql`, `0006_document_version.sql`, `0007_ocr_attempts.sql`, `0008_bridge_fingerprint.sql`, `0009_calendar_subscriptions.sql`, `0010_ocr_utc_budget.sql`, `0011_document_ai_provider.sql`, `0012_document_ai_analysis.sql`, `0013_google_oauth_grants.sql`, `0014_google_browser_redirect.sql`, `0015_ocr_space_utc_budget.sql`, `0016_gemini_daily_budget.sql`, `0017_google_oauth_callback_error.sql`. These are additive migrations, **not** migrations for the three existing apps. Execute locally in SQLite (or `wrangler d1 execute --local` only after creating a local database) before any production proposal. Do not run against HomeFlow, 家計簿 or 知学 databases, and do not create preview Cloudflare resources.

**Production safety:** The SQL is tested against local `sqlite3`, **not yet against real D1**. Do not auto-run on production; confirm a backup, current schema, and a production migration plan, and get approval. App-level logic must enforce exactly two users, permissions, imports, 2-phase R2 cleanup, idempotency, and transactional CAS updates. The SQLite trigger additionally blocks a third non-left account in the same household.

Important state machine: `documents.lifecycle=active|trashed|deletion_pending`. Soft delete changes D1 only. Permanent delete marks records inaccessible, checks whether each R2 `storage_objects` key has other valid references, calls `R2.delete(key)` only for last references, then removes private rows and records a content-free tombstone. R2 and D1 do **not** share an atomic transaction. A failed R2 operation must keep `deletion_jobs`/`storage_objects` state for safe retry; source files on Google Drive or Gmail must never be deleted by this app. Deletion of a lone attachment follows the same rule. Existing entries in 家計簿, HomeFlow, 知学 are unaffected by source deletion by default.

The `storage_objects` unique(owner_id, sha256, mime, quality_profile) key is for within-owner dedupe. The app must track unfinished uploads and not link to a non-`ready` object. If two documents share one original, the last-reference rule prevents accidental loss. Privacy scope is enforced in every query and service call, not only UI.

The initial schema deliberately has **no FTS virtual table** because D1 support and query budgets must be proved before enabling it. Bounded per-user searchable lists can rely on indices; avoid unbounded scans. Dates are UTC ISO-8601, except explicitly named `local_day` in JST. All money and currencies live in JSON candidates/confirmed fields with integer minor units and explicit ISO currency; do not infer FX rates.

`0006_document_version.sql` saves **source_document_date** and original evidence separately from **official_current_verified_at**. The latter stays NULL until an actual trusted-source verification workflow is implemented; imports and ZIP restores must never forge a verification timestamp. No separate Cloudflare resources are created.

`0007_ocr_attempts.sql`: per-user, per-R2-object experimental OCR suggestion cache. Only `success` rows contain candidate text. Any result remains unverified until the owner explicitly edits and saves it. The row is deleted with the last private `storage_objects` record by FK cascade; failed/empty OCR does not fabricate source text. No extra Worker, Cron, KV or R2 request is needed.

`0008_bridge_fingerprint.sql` locks the canonical first transmitted cross-App request and prevents sending a different body with the same idempotency key; concurrent senders are serialized using D1 CAS. Legacy uncertain writes without a stored digest fail closed. No production migration has been run.

`0009_calendar_subscriptions.sql` stores a revocable per-user SHA-256 secret token for calendar subscription. Raw token is only revealed once; shared documents are included only when explicitly marked shared, and event titles default to generic. No Cron, KV, Queue or R2 traffic is necessary.

`0010_ocr_utc_budget.sql`: per-app UTC-day counter shared by the two household users (default one model call/day). This does not read Cloudflare account-wide free Neurons. No preview resource is created, no production migration was executed.


`0011_document_ai_provider.sql`: stores the AI selection independently for every document, never as a global preference. Historic documents default to rules-only. Explicit Gemini consent timestamp is stored per document. This migration **does not initiate any AI inference or send files to Gemini**; live AI analysis still needs separate implementation and verification.


`0012_document_ai_analysis.sql`: per-document source-hash/model keyed analysis cache and one shared, UTC-day application limit. Does not represent account-wide free-tier remaining. AI results are suggestions only. Existing HomeFlow, 家計簿 and 知学 databases are not touched.

`0015_ocr_space_utc_budget.sql` stores the independent UTC-day OCR.space Engine 3 request count (20 across both family users by default) in the existing private D1. It does not consume the Workers AI OCR budget, does not create new resources, and is intentionally lower than the provider's 1,000/month Engine 3 free quota.

`0013_google_oauth_grants.sql`: scoped to the existing document assistant D1, stores one encrypted Gmail refresh token per signed-in local user with AES-GCM and authenticated user ID. No email contents, Gmail access tokens, or Google passwords persist. Apply production migration only after reviewed D1 backup. Requires Cloudflare GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and a random 256-bit hex GOOGLE_TOKEN_ENCRYPTION_KEY; missing config gracefully disables persistent grant mode.

`0014_google_browser_redirect.sql` upgrades existing encrypted grants for Gmail + Drive and adds user-bound short-lived OAuth transaction state with PKCE. Run only on document assistant D1 after verifying Time Travel bookmark; do not create Preview resources.

`0023_document_member_sync_intents.sql` is an unexecuted Draft migration. Frozen member approval snapshots require a dedicated 256-bit hex `DOCUMENT_INTENT_ENCRYPTION_KEY` Worker Secret and are AES-GCM sealed with immutable identity and digest as authenticated data. Missing or incorrect key fails closed; preserve the key for recovery. Do not enable the feature or run this migration in production without the separately approved deployment.


## Gemini 3.6 Flash shared request cap (0016)

- The same D1 `gemini_api_daily` table is shared across both household members and protects only the documented app's API calls to `gemini-3.6-flash`. It does not claim to account for other calls on the Google project or API key.
- At most **20 dispatched attempts per America/Los_Angeles calendar day** and **5 per UTC minute bucket**, using a single conditional SQLite UPDATE for each reservation. Failed upstream calls still count. Denied attempts do not contact Google.
- Reserve before calling Google, and fail closed when the migration or D1 service is missing. Successful document analysis remains cached. There is no automatic retry.
- The Pacific-day key handles daylight-saving time. New-model usage starts at zero and is distinct from prior Gemini 3.5 calls; the previous model's cache is not treated as a 3.6 result.
- Rollout order: review CI, back up or snapshot D1 as practical, apply this additive production migration, then deploy the existing production Worker only. Never create a preview resource.


## 2026-11-12 production migration ledger reconciliation

The live production database was previously patched manually for Google OAuth and OCR.space. Its actual schema contains `google_oauth_grants` (Gmail/Drive), `google_oauth_pending` with `error_code`, `ocr_space_utc_daily` and `gemini_api_daily`. Some corresponding `d1_migrations` entries were missing despite those tables/columns already existing. Do **not** blindly replay them: 0014 recreates the grants table and 0017 adds an already-present column.

On 2026-11-12 the operator captured a production D1 Time Travel bookmark, verified the existing four schemas and reconciled the missing ledger names (`0013`, `0014`, `0015`, `0017`). Readback confirmed 17 distinct migrations with no duplicate names; no user data or OAuth grants were changed. This is completed historical reconciliation, not an instruction to run those migrations again. Do not touch user documents, OAuth token values or other apps. The callback migration has been renamed from duplicate `0016_google_oauth_callback_error.sql` to `0017_google_oauth_callback_error.sql`; the Gemini 0016 remains unchanged. Every future release must compare live D1 schema and ledger before applying new migrations, and must never run test fixtures on production.
