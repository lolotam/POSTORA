# Unmatched receipts and operational failures, 28 December 2026

## What the admin panel measures

The [writer](../../supabase/migrations/20260825090001_fix_unmatched_observations_writer.sql) aggregates attempts by date, platform, recipient, event kind and reason. A row is neither a person nor a unique message. The [inbound handler](../../supabase/functions/facebook-instagram-webhook/index.ts) records routing failures after signature verification. An unsuccessful lookup does not prove which account a person connected or why routing failed.

Read-only snapshot at 04:51:36 UTC: of the latest 50 groups last seen within 168 hours, Instagram had 7 groups for 1 recipient and 13 attempts; Facebook had 1 group for 1 recipient and 2 attempts. Total: **8 daily groups, 2 distinct (platform, recipient ID) pairs, 15 attempts**. All had reason `unknown_recipient`. No matching active or inactive account was found by platform ID or Instagram aliases. This is not a count of lost messages. The earlier inventory of 10 retained rows included older groups.

The time filter selects groups by last observation before limiting the result. Attempts are whole group counts, including retries. No group crossed the cutoff in this snapshot; on other dates a group can include earlier attempts. The source does not retain per-attempt timestamps. An empty successful query establishes only that no matching observations were returned.

## Failure classification

Read-only `system_logs` error counts for the four sources, 27 December 00:00 through 28 December 04:51 UTC. Recovery evidence is separate from the error sample. Times are UTC.

| Path | Observed failure | Subsequent evidence |
| --- | --- | --- |
| [Scheduler](../../supabase/functions/process-scheduled-posts/index.ts) | Three `run_skipped_lease_unavailable` events: request transport failed at `acquire_cron_run_lease`. These ticks skipped work, not the normal lease-held case. | Last error 00:25 on 28 December. From 04:43 through 04:53 the gateway recorded 11 HTTP 200 responses and no lease-held skips were logged. No scheduled post was more than 15 minutes overdue at the backlog check. |
| [Deferred publishing](../../supabase/functions/reconcile-deferred-publishes/deps.ts) | Two request transport failures at `claim_post_completion_work`, last at 13:50 on 27 December. | The same gateway window showed 11 HTTP 200 responses for reconciliation. This proves later runs responded normally, not the outcome of every individual post. |
| [Competitor collection](../../supabase/functions/competitor-snapshot-sync/handler.ts) | One HTTP 503 `settings_unavailable` at 09:30 on 27 December. Reading or validating a required setting failed. This is distinct from `collection_disabled`. | The same `all` action logged `drained` with HTTP 200 at 09:32, the next scheduled interval. The error does not identify which setting failed. |
| [Inbound email](../../supabase/functions/resend-webhook/index.ts) | One HTTP 401 `list_failed` at 10:14 on 27 December. Resend rejected the attachment list request. The handler can still save the message with an empty list. | One inbound row with an empty list appeared in the following 12 seconds. Timing alone does not establish identity. No later inbound row with stored attachments was found by the check. **Recovery unverified**; confirm on a subsequent authorized inbound delivery with an attachment. |

The transport errors do not establish an infrastructure cause. The 401 does not identify a particular credential fault. No messages were replayed, no settings changed, and no credentials or message contents were inspected. The separate store webhook investigation still needs the store administrator's delivery log.
