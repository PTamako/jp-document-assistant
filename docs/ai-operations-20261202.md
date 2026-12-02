# AI operations and rollout — 2026-12-02

## Problem and behavior

The existing Qwen deadline returned `cloudflare_timeout` after 100 seconds and
changed both the analysis state and claim timestamp. A valid late provider reply
could no longer satisfy the original `pending` timestamp fence. The inference
could have consumed quota while its result was discarded, encouraging another
manual attempt. The outstanding promise was also not explicitly retained by the
scheduled execution context.

The deadline and model settings stay unchanged. The original operation is
attached to the same `ctx.waitUntil` before the deadline, within Cloudflare's
remaining invocation lifetime. This does not make a second call and does not guarantee that
arbitrarily late work will finish. Only a success for the same request ID, attempt,
started-at claim, provider and source hash can recover the timeout. The document
must still exist, its source text and version must match, and its owner and consent
must remain valid. An explicit new request supersedes the old one. Source edits,
deletion and account disable cannot be overwritten by a late result.

Qwen never automatically retries an ambiguous result. The existing single retry
for known Gemini 5xx failures remains bounded and separately labelled. If D1 work
delays dispatch beyond the Qwen deadline, no provider call starts afterwards.

## Private diagnostic metadata

Migration `0029_ai_diagnostics.sql` adds `ai_inference_attempts` and `ai_cron_daily`
to the existing D1. No new Cloudflare resource is needed. Logging remains at 1%
head sampling with invocation logs disabled; no trace collection is enabled.

Each recorded attempt has random task/request/inference IDs, provider/model,
request origin (`import`, `manual`, `unknown`), retry origin (`none`, `manual`,
`automatic`, `unknown`), cycle attempt number, timestamps and safe outcomes.
Manual retries share the opaque task ID while receiving a new request ID;
automatic retries retain the initiating request ID and increment the attempt.
These IDs are not derived from any document, user or source hash.

The diagnostic tables contain no document or user identifiers, original text,
prompt, response, source hash, storage key, URL, email address or raw error.
Token counts are stored only when reported by the provider; absent metrics are
NULL, never zero. `duration_ms` measures this application's provider round trip,
not Cloudflare's separately reported model execution time.

| Status | Interpretation |
| --- | --- |
| `started` | Attempt record exists; final outcome is not confirmed |
| `timeout_uncertain` | UI deadline passed; provider outcome remains uncertain |
| `success` | Matching successful response was saved |
| `late_success` | The original successful response was safely saved after the deadline |
| `failed` | A known, safely classified failure returned |
| `superseded` | Result cannot update a newer request, changed source or invalid owner |
| `not_dispatched` | Authorization/deadline stopped the provider call |

`dispatched=1` confirms the application invoked the provider. NULL is unknown,
including a runtime termination before completion; it must not be counted as zero.
A dispatch is not proof that a provider invoice charged it. Historical rows cannot
be reconstructed from current jobs or from time-adjacent GraphQL requests.

## Retention and extra D1 work

Inference metadata expires after 30 days. Its timestamp index supports expiry
before each new diagnostic insertion, and the existing daily retention pass also
expires it. Records with no subsequent traffic may remain until that existing
scheduled pass runs; a platform outage is not bypassed by creating another Cron.
No R2 cleanup occurs.

The Cron table retains 30 UTC dates, one row per date. The existing 288 scheduled
slots/day use arrival/completion/failure masks of 288 characters each. Arrival is
mapped from `controller.scheduledTime`, so an observed 8-second dispatch offset
does not appear as a missing five-minute slot. Duplicate arrivals increment the
counter but share the same bit. Missing data cannot establish that a Cron failed.
`completed_slots` records completion of this handler's queue-processing and
retention batch. A Qwen attempt that hit its UI deadline may still be running in
the original `ctx.waitUntil`; the batch bit does not establish termination of the
whole Cloudflare event or the provider operation. Use the separate attempt status
for that result, and Cloudflare's event status for the platform outcome.

Normal extra work:

- **Two small write statements per scheduled invocation**, normally 576/day,
  without changing the invocation frequency or launching idle AI calls.
- **One INSERT and one terminal UPDATE per AI attempt**, plus indexed expiration.
  A deadline can add one diagnostic UPDATE. Actual D1 billed row writes also
  include affected index entries; use API metadata rather than equating a statement
  with exactly one billed row.
- Daily expiry removes only old rows in the two new tables. No business rows are
  deleted by this feature. The existing OAuth retention behavior is preserved.
- Failed diagnostic persistence emits only the fixed category
  `ai_diagnostics_unavailable` under the existing log sampling. It never retries
  a provider call or changes a successful business result into failure.

The existing limits still bound provider dispatches: Qwen 5 per UTC day for
document analysis and Gemini 500 per Pacific calendar day across this app's
Gemini callers, with 15 per minute. Diagnostic insertion happens only after the
corresponding reservation succeeds. A normal completed attempt adds three SQL
statements including the indexed expiry; a Qwen deadline adds at most one more.
For planning a normal UTC day, a deliberately generous statement estimate is
`576 + 3 × (5 + 1,000) + 5 + 2 = 3,598`: a UTC day can intersect two Pacific quota
days, and the final two statements are daily expiration. This deliberately loose
estimate assumes all shared Gemini quota is spent on this analysis path. Duplicate
platform Cron deliveries add two statements each; completions or reservations
carried across midnight also shift work between dates. Thus this is not a strict
wall-clock daily maximum, and 576 is the ordinary schedule count rather than a
guaranteed absolute platform-delivery limit. Expiration may
delete multiple expired rows, and indexes add billed row writes; these statement
counts are not D1 billing estimates. This change does not raise limits, select a
different model or alter provider billing.

## Read-only weekly queries

Use explicit UTC half-open windows; keep GraphQL totals and application telemetry
separate, because direct API calls and other Workers do not appear in this table.

```sql
SELECT substr(started_at,1,10) AS day_utc,provider,model_id,
       request_origin,retry_origin,status,
       COUNT(*) AS recorded_attempts,
       SUM(CASE WHEN dispatched=1 THEN 1 ELSE 0 END) AS known_dispatches,
       SUM(CASE WHEN dispatched IS NULL THEN 1 ELSE 0 END) AS unknown_dispatches,
       SUM(input_tokens) AS input_tokens,
       SUM(output_tokens) AS output_tokens,
       AVG(duration_ms) AS average_round_trip_ms
FROM ai_inference_attempts
WHERE started_at >= ? AND started_at < ?
GROUP BY day_utc,provider,model_id,request_origin,retry_origin,status
ORDER BY day_utc,provider,model_id;
```

NULL sums mean unavailable metrics, not zero. Partial token coverage should be
reported alongside `COUNT(input_tokens)` / `COUNT(output_tokens)` when comparing
with provider totals. Do not infer duplicate documents from opaque task IDs.

```sql
SELECT day_utc,start_count,finish_count,failure_count,processed_jobs,
       max_delay_ms,total_duration_ms,
       288-length(replace(started_slots,'1','')) AS observed_arrival_slots,
       288-length(replace(completed_slots,'1','')) AS observed_completion_slots,
       started_slots,completed_slots,failed_slots
FROM ai_cron_daily
WHERE day_utc >= ? AND day_utc < ?
ORDER BY day_utc;
```

The 2026-11-27 00:00 and 2026-11-28 09:20 UTC gaps predate this telemetry.
Their causes remain unconfirmed. New rows distinguish missing arrival evidence,
observed unfinished work and caught failure without modifying the schedule.

## Deployment and validation

1. Review the exact PR head and run the existing Node, SQLite/Python and build
   gates. The regression suite covers timeout recovery, new manual requests,
   source version changes, owner disable, deletion, retry origins, D1 failure,
   privacy, the deadline-before-dispatch case and a completion/timeout race.
2. Read the production migration ledger and `PRAGMA table_info(document_ai_jobs)`.
   Confirm 0029 is not partially applied; capture the current D1 Time Travel
   bookmark before applying the additive migration once.
3. Apply only 0029 to the existing document-assistant database, then deploy the
   reviewed Worker. Do not replay earlier historical migrations.
4. Confirm the deployed version and unchanged Cron/logging settings. Let the next
   ordinary Cron provide heartbeat evidence. Do not create a paid inference merely
   to test telemetry and do not replay a missed historical scheduled event.

Official runtime references:

- https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/
- https://developers.cloudflare.com/workers/observability/logs/workers-logs/

