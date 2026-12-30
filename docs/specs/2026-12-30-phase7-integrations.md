# Phase 7 — WhatsApp, analytics and AI providers

Base `00e13592`, 2026-12-30. Source: approved Phase 0 plan of 28 December, part 3b, units 7.1–7.4. [Earlier issue inventory](../handover/2026-12-19-postora-handoff.md). Manual Spec Kit fallback: only the constitution is installed; graphify CLI unavailable.

## Phase End Goal

Prove account continuity and ownership on reconnect, and make reports and provider status agree with the current source. Deliver and verify the permitted subset only. A held check is not a pass and does not close its parent ticket.

## Sequential tasks and binary acceptance

1. **7.1 P1 — WhatsApp continuity** (#527, #250, #252, #415; follows 3.1). (a) Same-number reconnect keeps the original account and settings; a different number is refused. (b) Expired pending sessions are cleaned without deleting live sessions. (c) Renewal and recovery require proof on an approved test number only. Use isolated existing reconnect and sweep fixtures. Identity, deletion, credential changes and live trials are held.
2. **7.2 P1 — messaging and procedures** (#213, #210; follows 7.1). (a) Approved send paths honor opt-out. (b) A confirmation cannot bind to a different order. (c) No duplicate lead: independently verify the existing conflict contract, including an empty returned set for an ignored duplicate. Do not equate this with deduplication of independent new flows. Durable deduplication, authorization and changes to consent policy are held.
3. **7.3 P2 — Meta analytics and release evidence** (#350, #351, #352, #354, #356, #368, #524; depends on 6.1). (a) Identity and permissions match, without credentials in URLs. (b) Reports and period values match their source and one failed day does not suppress other days. (c) Incomplete release evidence is refused; 503 and MAH04 are recorded accurately. Use focused fixtures and the Instagram release gate suite. No activation or dependency on held capability backfill; permissions, secrets, long-running worker and database changes are held.
4. **7.4 P2 — provider health and catalog** (#154, #417, #608, #665, #700; independent). (a) Stale test results cannot change replacement credentials. (b) Only proven catalog rows may change; retain any RPC with consumers. (c) Verify AtlasCloud against a valid receipt covering model IDs, image input and probe. Isolated provider tests are not live evidence. Credential, migration, production data and paid checks are held.

## Exit and release gates

Check current main against existing work first. Classify by actual risk: read-only evidence and documentation Light; bounded application or test changes Medium with independent tests and required review. No Heavy work, PR 3a, Stripe, #697/#698, server-side durable deduplication, expenses, secret access, irreversible changes or live sends. No policy changes. One focused proof per criterion; 20 minutes per assignment, one attempt plus one targeted correction, then escalate. Keep unrelated work deferred.

Pass only when every permitted task is verified and merged, `DB`, `node --test scripts/check-instagram-release-gates.test.mjs` and isolated provider checks pass, and no open regressions remain in changed modules. Require green CI on the exact head, verified scoped backup and reverse patch before automatic deployment, then check the merged tree and deployed changes. No manual deployment or production migration. Report PR and evidence links separately from held work.
