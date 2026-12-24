# POSTORA Constitution

## Core Principles

### I. Account ownership

Enforce account ownership structurally in SQL or composite keys when a service role bypasses
row policies. Handle failed reads explicitly so they cannot become empty results or destructive
saves.

### II. Publishing and observability

Record refused work before returning early. Keep permissions monotonic and verify the affected
publishing path. Follow the [architecture rules](../../ARCHITECTURE.md) for application and
Edge Function changes.

### III. Evidence before integration

The manager records scope, risk tier and acceptance checks before work. For Medium and
Heavy, a separate test author works from the specification and owns all test changes.
The application implementer writes application code only. Preserve that separation during
fixes and escalation. Check the current revision and required reviews before merging.

### IV. Owner communication

Use Arabic for every message to the owner, including progress updates, questions, decision
cards, explanations and final reports, even when the request is in English. Keep English
only for technical terms, tool and model names, commands, paths, code identifiers, exact
UI labels and errors. Explain their meaning in Arabic. Keep project conventions for code,
commits and repository documentation. Present every owner request, decision card,
confirmation or recommendation that calls for a choice through the interactive input card
tool (such as `ask_question` / `AskUserQuestion`) with concrete options and the recommended
option placed first (prefixed with `(Recommended)`), rather than plain prose bullets alone.

### V. Release authority

Honor explicit holds, release prerequisites and project-specific checks. An approved
merge can trigger its existing automatic deployment. Manual deployment and production
migrations require separate owner approval, including a merge that applies a migration.
Report delivery and verified deployment separately.

## Project constraints

Reserve a unique migration version and recheck it against the current base before merging.
Apply approved prerequisites before dependent code. Retain the [release and conflict
checks](../../docs/decisions/2026-11-19-delivery-tiers.md#before-merge) and verify releases
separately.

## Development workflow

Read this constitution at task start and on handoff. The manager includes its path and
relevant constraints in each brief. Before implementation and during review, check the
plan and proposed changes against them. Resolve conflicts before proceeding.

The [delivery policy](../../docs/delivery-pipeline.md) defines roles, checks and review
limits. For ordinary Medium work, planning includes producing and checking the task list.
Keep the complete Heavy workflow and stronger project requirements.

## Governance

Record owner-approved amendments here and explain their scope in the pull request.
Increment the major version for incompatible changes, the minor version for additions,
and the patch version for clarifications. Update the amendment date and check the links
in [AGENTS.md](../../AGENTS.md) and [CLAUDE.md](../../CLAUDE.md). An unresolved conflict
with an owner decision or a hold must be raised with the owner before the affected action.

**Version**: 1.1.0 | **Ratified**: 2026-12-22 | **Last Amended**: 2026-12-24
