# Decision: MCP full control for AI agents

Date: 2026-12-03. Decided by Waleed (owner), through question cards in the manager thread. This record answers the open questions in `docs/superpowers/plans/2026-12-03-mcp-agent-full-control.md` §4.

Delivery tier: **HEAVY**, for every phase.

| Question | Decision | Source |
|---|---|---|
| Q1. One connection or keep the split | **A. Keep the split.** `/mcp`, `/mcp/read` and `/mcp/inbox` stay separate, and the Postora skill explains which connection to use for which job. | Owner card |
| Q2. Confirmation for destructive tools | **B plus C.** A two-step preview token is the default for every destructive tool. Owner approval out of band, in the web app or by emailed link, is required for this short list: broadcasts, bans, message deletion, and switching automation on. Needs a migration (phase 8), which goes to Waleed for card approval. | Owner card |
| Q3. OAuth scope granularity | **A.** Add the eight family scopes and make the four inbox scopes grantable. Per-account grants (option C) may follow later. | Owner card |
| Q4. YouTube functions that refuse the service role | **A. Extract the operations into shared modules.** The functions' own JWT checks stay unchanged. | Planner recommendation; technical, no owner question asked |
| Q5. Behaviour change for existing API/n8n callers | **A. Change it for everyone**, with a changelog entry and a "What's New" post. | Owner card |
| Q6. Order | **A. The plan's order:** fixes, reads, YouTube, configuration, engagement, destructive, then the skill. | Owner card |
| Q7. Change log for agent edits to persona and rules | **A. A table plus a "changes" view with one-click revert.** Needs a migration (phase 6), which goes to Waleed for card approval. | Owner card |
| Q8. Instructions on connect | **A.** Resources, the `get_postora_skill` tool and a prompt; use `instructions` only if a newer SDK supports it. | Planner recommendation; technical |
| Q9. Publish the skill publicly | **A. Yes.** A download on the docs page plus a public repository. It contains no secrets. | Owner card |
| Q10. WhatsApp templates and broadcasts via MCP | **B. Add them behind owner approval** (the Q2 option C flow). This lifts the partner-api template suspension for MCP only through that approval flow. | Owner card |
| Q11. Frontend freeze | **Treated as over.** Frontend navigation work merged on main on 2026-12-03 (#575, #579). The manager inferred this; it was not asked on a card. Confirm before phase 4 starts. | Manager inference |

## Migrations this implies (each needs Waleed's card approval before its merge)

- Phase 6: the agent change-log table (Q7 A).
- Phase 8: the owner-approval requests table (Q2 C), also used for WhatsApp templates and broadcasts (Q10 B).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
