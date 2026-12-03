# Decision: MCP full control for AI agents

Date: 2026-12-03. Decided by Waleed (owner), through question cards in the manager thread. This record answers the open questions in `docs/superpowers/plans/2026-12-03-mcp-agent-full-control.md` §4.

Delivery tier: **HEAVY**, for every phase.

| Question | Decision | Source |
|---|---|---|
| Q1. One connection or keep the split | **A. Keep the split.** `/mcp`, `/mcp/read` and `/mcp/inbox` stay separate, and the Postora skill explains which connection to use for which job. | Owner card |
| Q2. Confirmation for destructive tools | **B plus C.** A two-step preview token is the default for every destructive tool. Owner approval out of band, in the web app or by emailed link, is required for this short list: broadcasts, bans, message deletion, and switching automation on. It is mandatory for every account, not a per-account opt-in, and there is no fallback to a preview token. Needs a migration (phase 6, the action gate), which goes to Waleed for card approval. | Owner card |
| Q3. OAuth scope granularity | **A.** Add the eight family scopes and make the four inbox scopes grantable. Per-account grants (option C) may follow later. | Owner card |
| Q4. YouTube functions that refuse the service role | **A. Extract the operations into shared modules.** The functions' own JWT checks stay unchanged. | Planner recommendation; technical, no owner question asked |
| Q5. Behaviour change for existing API/n8n callers | **A. Change it for everyone**, with a changelog entry and a "What's New" post. | Owner card |
| Q6. Order | **A. The plan's order:** fixes, reads, YouTube, configuration, engagement, destructive, then the skill. | Owner card |
| Q7. Change log for agent edits to persona and rules | **A. A table plus a "changes" view with one-click revert.** Needs a migration (phase 7), which goes to Waleed for card approval. A revert checks the current revision first and reports a conflict when a later edit exists. | Owner card |
| Q8. Instructions on connect | **A.** Resources, the `get_postora_skill` tool and a prompt; use `instructions` only if a newer SDK supports it. | Planner recommendation; technical |
| Q9. Publish the skill publicly | **A. Yes.** A download on the docs page plus a public repository, generated from all three endpoint views so every tool is documented. It contains no secrets. | Owner card |
| Q10. WhatsApp templates and broadcasts via MCP | **B. Add them behind owner approval** (the Q2 option C flow). Two gates apply, in this order: first the existing engineering restoration gate on the partner-api template suspension (`supabase/functions/partner-api/router.ts:296-310`), which MCP shares and which owner approval does not lift; then owner approval for each send. | Owner card |
| Q11. Frontend freeze | **Over.** Phase 4 proceeds as planned. | Owner card |

## How the plan applies these decisions (added after review round 1)

These points narrow or clarify a decision. The owner answered C1 to C4 by card on 2026-12-03.

- **Q1.** Separate endpoints protect only when they are used from separate agent contexts. Postora cannot control how a host combines connectors. The skill says so and recommends separate contexts with a restricted handoff.
- **Q2 B.** A signed token alone cannot be single-use. The preview token is backed by a durable row with an atomic claim, and a retry after a timeout returns the recorded outcome.
- **Q2 B and C.** Confirmation and approval are enforced by the n8n-api route that executes the action, so a raw API key cannot bypass them.
- **Q2 C.** "Switching automation on" also covers creating an active rule, and editing a live rule or the persona while automation is on. Those edits are staged in the approval request and applied only when the owner approves.
- **Q3.** A grant is bound to the endpoint it was approved for, and the binding survives refresh. A new scope never becomes active on an old grant or a pending authorization without fresh consent.
- **Q5 / C1 (owner card): apply to everyone, with no opt-in.** The owner chose to make the TikTok privacy fix take effect for every caller, including legacy callers that already send a public value; the plan's opt-in narrowing (`tiktok_options_version: 2`) is **not** adopted. The phase that ships it must: (1) announce the change ahead of the deploy in a "What's New" post and the changelog, naming the date; (2) still refuse any level the account's TikTok creator info does not allow; (3) keep `SELF_ONLY` when the caller sends no privacy value. Phase 1 merges only after Waleed's card approval, because it changes outward visibility of customer posts.
- **C2 (owner card): yes, for everyone at once.** The preview gate applies to direct API and n8n callers of the five existing destructive routes in the same release as MCP. A new `n8n-nodes-postora` release that supports the preview step ships in the same window, with a "What's New" post that tells n8n users to update the node.
- **C3 (owner card): the frontend freeze is over.** Phase 4 proceeds as planned.
- **C4 (owner card): lifetimes accepted.** A preview token lives 5 minutes; an owner-approval request stays pending for 24 hours; after approval, the agent has 15 minutes to execute.

### Notes from review round 2

- **C1.** A TikTok request is refused, not downgraded, when the creator info cannot be fetched or does not confirm the requested value.
- **C2.** n8n community nodes do not update by themselves. A workflow on an older node gets a refusal and performs nothing until the node is updated; the announcement names the cutover date ahead of time.
- **Merge approvals.** Phases 1, 8 and 9 also merge only on Waleed's card: phase 1 changes the visibility of customer posts, and phases 8 and 9 change what a credential may reach.

### Appendix A decisions (owner card answers, 2026-12-03)

| Item | Owner's answer |
|---|---|
| Endpoint-restricted API keys | **Optional, for new keys.** An owner can create a key limited to one endpoint. Existing keys keep working on all three endpoints, so nothing breaks. It needs a migration, which goes to Waleed for card approval before merge (phase 4). |
| Does mandatory owner approval extend to partner-api writers? | **No.** It applies to MCP and the n8n/API routes only. partner-api is reviewed separately later. |
| `webhooks/:id` DELETE and `posts/reschedule` | **Both go under the preview gate**, at the same time as the other five routes (C2), and the same n8n node release covers them. |
| `hide_comment` on `/mcp/inbox` | **Keep it, without owner approval**, with a per-account hourly cap and a log the owner can see and restore from. |

Review round 3 also added: phases 2 and 3 merge only on Waleed's card, because they give credentials new reads; and a change to an agent tool needs owner approval when the agent is enabled.

## Migrations and merge approvals this implies

A PR merges only after Waleed's card approval when it contains a migration, money, or permissions/auth.

| Phase | Migration | Waleed's approval before merge |
|---|---|---|
| 1. Fixes | No | Yes (visibility of customer posts, C1; permissions/auth) |
| 2 and 3. New reads | No | Yes (permissions/auth) |
| 4. Scopes, consent, endpoint binding | Yes: bound resource and consent version on the OAuth tables; token family; webhook grant link; optional endpoint-restricted keys; one-time strip of unknown scopes | Yes (permissions/auth, migration) |
| 5. YouTube read | Possible | Yes (permissions/auth) |
| 6. Action gate | Yes: the action-claims table (Q2 B and C, Q10 B, send idempotency) | Yes (permissions/auth, migration) |
| 7. Configuration writes | Yes: the agent change-log table (Q7 A) | Yes (migration, permissions/auth) |
| 8. Content and engagement writes | No | Yes (permissions/auth) |
| 9. Destructive tools | No | Yes (permissions/auth) |

🤖 Generated with [Claude Code](https://claude.com/claude-code)
