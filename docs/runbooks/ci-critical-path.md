# Postora CI critical path and measurement

Waleed owns the measurement and two-week report. Track rollout and the **2026-12-02** Kuwait-time checkpoint in [Postora issue #438](https://github.com/lolotam/POSTORA/issues/438). If CI rolls out later, set the final comparison due date to 14 calendar days after rollout and post the rollout status at the checkpoint.

## Before rollout

Five distinct successful code PRs, all first attempts on GitHub-hosted `ubuntu-24.04`. Wall time starts at the CI run creation timestamp and ends at the last check completion in the named cohort. Runner time sums job start-to-finish durations and excludes queue time. These are measured job minutes, not billing records.

### Cohort membership

The core CI cohort uses the seven rows below. For wall time, start at creation of the pull-request CI run and stop when the last of its seven named checks completes successfully. This is a composite timing endpoint. The two aggregate checks keep their existing names. Include the shard jobs and both aggregate jobs in post-rollout runner minutes because each runs on its own runner.

| Baseline check and runner job | Post-rollout wall-time check | Post-rollout runner jobs to sum |
| --- | --- | --- |
| Read-only analytics probe safety | Read-only analytics probe safety | Same job |
| npm run typecheck | npm run typecheck | Same job |
| npm run test | npm run test | Vitest shard 1/2, Vitest shard 2/2, npm run test |
| npm run build | npm run build | Same job |
| Lint/i18n: no regressions | Lint/i18n: no regressions | Same job |
| Deno service proxy and MCP | Deno service proxy and MCP | Deno service and publishing suites, Deno analytics deadline suite, Deno WhatsApp bridge and partner-api suites, Deno service proxy and MCP |
| Postgres baseline plus delta | Postgres baseline plus delta | Same job |

The browser-inclusive cohort adds **Canonical Instagram Auth SQL API MCP contract** and **Isolated owner Auth SQL browser journeys** from the separate Owner analytics local journeys workflow. Both keep their names and remain one job each. Sum both in runner minutes and use the last successful completion across all nine named checks as the wall-time endpoint. Use this cohort only when both browser jobs ran. Review-bot and security results are outside the timing cohorts and retain their existing role in merge decisions.

| CI run | Core gate wall time | Core runner minutes | Both browser checks ran | Runner minutes including browser checks |
| --- | ---: | ---: | --- | ---: |
| [44113995137](https://github.com/lolotam/POSTORA/actions/runs/44113995137) | 11m 56s | 27.78 | Yes | 35.48 |
| [43919780933](https://github.com/lolotam/POSTORA/actions/runs/43919780933) | 13m 57s | 36.62 | Yes | 46.82 |
| [43861731716](https://github.com/lolotam/POSTORA/actions/runs/43861731716) | 12m 20s | 31.45 | No | — |
| [43697917412](https://github.com/lolotam/POSTORA/actions/runs/43697917412) | 11m 17s | 28.87 | Yes | 38.95 |
| [43670153330](https://github.com/lolotam/POSTORA/actions/runs/43670153330) | 13m 14s | 34.90 | Yes | 44.55 |

Core medians (`n=5`) are **12m 20s** and **31.45 aggregate runner minutes**. For the browser-inclusive cohort (`n=4`), medians are **12m 35s** and **41.75 aggregate runner minutes**. Browser jobs finished ahead of the core CI gate in all four.

**Deno WhatsApp bridge and partner-api suites** is a fourth runner job behind the **Deno service proxy and MCP** gate, so its runner minutes belong in the post-rollout Deno sum. It measured **21 s** (0.35 runner minutes) in [run 46478948634](https://github.com/lolotam/POSTORA/actions/runs/46478948634), starting at 17:57:11Z and finishing at 17:57:32Z. The last core check in that run, **Deno service proxy and MCP**, completed at 18:07:14Z, so this job finished 9m 42s ahead of the wall-time endpoint and does not move it. The five baseline rows above predate the job, so their recorded runner minutes do not include it; add its measured duration to the Deno row's sum in every post-rollout run and state the baseline gap alongside the comparison.

The latest 30 CI pull-request runs at baseline were 22 successes, four failures, and four cancellations, all attempt 1. This reliability cohort includes repeated pushes to the same PR and is separate from the five-run timing cohort. No historical per-job peak resource readings were available in the Actions job summaries. Runner labels match. Per-run image revision and dependency-cache warmth were not established, so the baseline has that comparability limit. There is no explicit package-cache step in the affected jobs on the baseline workflow. The GitHub branch APIs reported no branch protection or effective rules for main when sampled. The named checks below remain Postora's merge criteria, implemented as workflow outcomes.

### Frozen Deno lockfile maintenance

When a suite under `supabase/functions/whatsapp-evolution-bridge` or `supabase/functions/partner-api` adds, updates, or drops a remote/JSR/npm import, regenerate `scripts/ci/deno-bridge-partner-api.lock` using **Deno 2.9.8** against an empty `DENO_DIR` so stale local caches do not embed outdated CDN hashes:

1. Collect the sorted `*.test.ts` inventory from both `supabase/functions/whatsapp-evolution-bridge` and `supabase/functions/partner-api`, remove `scripts/ci/deno-bridge-partner-api.lock`, and regenerate it in a fresh `DENO_DIR` with `--frozen=false --reload`:
   ```bash
   suites=$(find supabase/functions/whatsapp-evolution-bridge supabase/functions/partner-api -type f -name '*.test.ts' | sort)
   gen_dir=$(mktemp -d)
   verify_dir=$(mktemp -d)
   rm -f scripts/ci/deno-bridge-partner-api.lock
   DENO_DIR="$gen_dir" deno test --no-config --import-map=scripts/ci/deno-analytics.import-map.json --lock=scripts/ci/deno-bridge-partner-api.lock --frozen=false --reload --node-modules-dir=none --allow-env --allow-read $suites
   ```
2. Verify cold-runner reproducibility in a second clean `DENO_DIR` with `--frozen` before committing both the code change and updated `scripts/ci/deno-bridge-partner-api.lock`:
   ```bash
   DENO_DIR="$verify_dir" deno test --no-config --import-map=scripts/ci/deno-analytics.import-map.json --lock=scripts/ci/deno-bridge-partner-api.lock --frozen --node-modules-dir=none --allow-env --allow-read $suites
   rm -rf "$gen_dir" "$verify_dir"
   ```

## Change and applicability

- Build and typecheck already start as independent matrix jobs. Both path-filtered browser jobs already run independently of the main build, using isolated SQL and Auth and their existing fixture safety steps. Their order and triggers stay intact.
- Deno was the last core job in three runs, and Vitest in two. In [the newest sample](https://github.com/lolotam/POSTORA/actions/runs/44113995137), the isolated analytics deadline step occupied 285 of the Deno job's 712 seconds. It uses synthetic dependencies and standalone Deno imports, so it can run on its own runner alongside the remaining Deno suites. Both must be successful for **Deno service proxy and MCP**.
- Vitest's two isolated shards partition the original file inventory. Both must be successful for **npm run test**. Each shard records runner memory before execution and the test process's peak RSS via GNU time. Peak process RSS is an indicator, not total worker-tree memory. Check pass/fail/retry evidence and spot-check runner logs after rollout. Extra runners, repeat setup and the two aggregation jobs can increase runner minutes even as wall time falls.
- The Postgres job shares one migrated disposable database across its integration steps. It is not on the measured critical path and splitting it would repeat setup or change isolation assumptions.
- The Actions workflows do not build multiple Docker targets or a pre-merge staging image. The repository Dockerfile has a builder stage and one final nginx image. The database pull/service is not an image build. Shared-stage reuse across targets and two-build memory validation do not apply. Moving an image build to main would lose pre-merge image validation if such a gate is introduced. It requires a separate impact review and applicable approval. Existing image release and deployment paths are unchanged.

## After rollout

Record the rollout SHA/date and update the tracker due date. Use five successful first-attempt code PR runs on distinct branches with the same runner class and equivalent checks. Keep main and reruns separate. Keep path-filtered browser runs in the expanded cohort only and separate clearly different image/cache conditions. Record missing metadata and any timing differences that change which job is last. Include all observations, including errors, cancellations, timeouts, OOM signals and retries, in the reliability cohort separately from successful timing runs.

After two weeks, report sample sizes, baseline and rollout medians, and rollout minus baseline in seconds/minutes and percent. Include the cost and reliability tradeoffs and any resource pressure you can substantiate. Report available samples and limitations if the window yields fewer than five comparable runs.

## Two-week measurement report (2026-11-18 to 2026-12-02)

- **Rollout**: [PR #439](https://github.com/lolotam/POSTORA/pull/439) merged commit `62d06f1ddd39ca72811505bb56d461b26ffca7da` at `2026-11-18T00:35:48Z` (`2026-11-18` Asia/Kuwait). **Rollout-to-checkpoint window**: `2026-11-18T00:35:48Z` through `2026-12-02T20:59:59Z` (end of the `2026-12-02` Asia/Kuwait checkpoint calendar day, `23:59:59+03:00` — `20h 24m 11s` past the exact +14×24h mark `2026-12-02T00:35:48Z`, adding `23` CI runs including the three newest timing-cohort runs `#569`, `#568`, and `#565`).
- **Aggregate gate confirmation**: In `.github/workflows/ci.yml`, `npm run test` (`node-test`, `if: always()`) requires both `Vitest shard 1/2` and `Vitest shard 2/2` to succeed, and `Deno service proxy and MCP` (`deno-proxy-mcp`, `if: always()`) requires `Deno service and publishing suites`, `Deno analytics deadline suite`, and `Deno WhatsApp bridge and partner-api suites` (added `2026-11-30T19:30:18Z` in PR #541) to succeed.

### Post-rollout timing cohort (`n=5` core, `n=5` browser-inclusive)

Out of 89 distinct branches with successful attempt-1 PR CI runs in the window, the core cohort was selected strictly from core CI results **before** checking the browser workflow: taking the five newest successful attempt-1 code PR CI runs on distinct branches (`ubuntu-24.04`, all post-PR #541; no newer qualifying core branch was skipped) yields `#569`, `#568`, `#565`, `#566`, and `#563`. The browser-inclusive cohort (`n=5`) was then derived from those same five core runs by matching each `head_sha` to its `Owner analytics local journeys` run, where all five happened to run and pass both browser checks on attempt 1:

| CI run | PR / branch | Core gate wall time | Core runner min (excl. bridge) | Browser run | Runner min incl. browser (excl. bridge) |
| --- | --- | ---: | ---: | --- | ---: |
| [46862877334](https://github.com/lolotam/POSTORA/actions/runs/46862877334) | #569 (`fix/stripe-webhook-562`) | 9m 56s | 32.18 (31.70) | [46862877304](https://github.com/lolotam/POSTORA/actions/runs/46862877304) | 41.47 (40.98) |
| [46844507521](https://github.com/lolotam/POSTORA/actions/runs/46844507521) | #568 (`feat/nav-steps-4-7`) | 11m 00s | 32.07 (31.75) | [46844507588](https://github.com/lolotam/POSTORA/actions/runs/46844507588) | 40.87 (40.55) |
| [46784585036](https://github.com/lolotam/POSTORA/actions/runs/46784585036) | #565 (`feat/ai-subscription-device-login`) | 10m 12s | 30.98 (30.55) | [46784585120](https://github.com/lolotam/POSTORA/actions/runs/46784585120) | 38.93 (38.50) |
| [46778522972](https://github.com/lolotam/POSTORA/actions/runs/46778522972) | #566 (`feat/nav-steps-2-3`) | 10m 22s | 33.43 (32.93) | [46778523127](https://github.com/lolotam/POSTORA/actions/runs/46778523127) | 41.63 (41.13) |
| [46756540437](https://github.com/lolotam/POSTORA/actions/runs/46756540437) | #563 (`feat/nav-tree-step1`) | 11m 00s | 30.77 (30.37) | [46756540397](https://github.com/lolotam/POSTORA/actions/runs/46756540397) | 39.27 (38.87) |

| Cohort metric | Baseline median | Rollout median (`n=5`) | Rollout minus baseline |
| --- | ---: | ---: | ---: |
| Core gate wall time (`n=5` baseline) | 12m 20s (740 s) | 10m 22s (622 s) | -1m 58s (-118 s, -15.9%) |
| Core runner minutes (`n=5` baseline, incl. bridge) | 31.45 min | 32.07 min | +0.62 min (+37 s, +2.0%) |
| Core runner minutes (`n=5` baseline, excl. bridge) | 31.45 min | 31.70 min | +0.25 min (+15 s, +0.8%) |
| Browser-inclusive wall time (`n=4` baseline) | 12m 35s (755 s) | 10m 22s (622 s) | -2m 13s (-133 s, -17.6%) |
| Browser-inclusive runner minutes (`n=4` baseline, incl. bridge) | 41.75 min | 40.87 min | -0.88 min (-53 s, -2.1%) |
| Browser-inclusive runner minutes (`n=4` baseline, excl. bridge) | 41.75 min | 40.55 min | -1.20 min (-72 s, -2.9%) |

- **Critical-path shift**: `Deno service proxy and MCP` was the last core check in 5 of 5 runs (`596–660 s` from CI creation; `Deno service and publishing suites` ran `585–651 s` while `Deno analytics deadline suite` ran `298–303 s`, `Deno WhatsApp bridge and partner-api suites` ran `19–30 s`, `Vitest shard 1/2` ran `183–283 s`, and `Vitest shard 2/2` ran `160–176 s`). Browser checks finished `303–386 s` ahead of the core gate in all 5 runs (`246–293 s` from CI creation).

### Reliability, main pushes, and reruns (separate from timing cohort)

- **All CI runs (`n=541`, `534` attempt 1, `7` rerun on `run_attempt = 2`)**: Latest outcome per run ID: `341` successes, `42` failures (`57` failed jobs, zero `timed_out`), `158` cancellations. Attempt-1 outcome (before retries): `335` successes, `48` failures, `158` cancellations (all `7` reruns failed on attempt 1).
- **Pull-request CI runs (`n=328`)**: Latest outcome: `172` successes (`168` attempt 1, `4` attempt 2), `27` failures (`26` attempt 1, `1` attempt 2), `129` cancellations (all attempt 1, concurrency-superseded); attempt-1 outcome: `168` successes, `31` failures, `129` cancellations. In the latest 30 PR CI runs of the window: latest outcome `23` successes, `4` failures, `3` cancellations (`29` attempt 1, `1` attempt 2 rerun [46836979816](https://github.com/lolotam/POSTORA/actions/runs/46836979816)), and attempt-1 outcome `22` successes, `5` failures, `3` cancellations, vs. `22` / `4` / `4` (all attempt 1) at baseline.
- **`main` push CI runs (`n=91`, all attempt 1)**: `87` successes, `2` failures ([45374604852](https://github.com/lolotam/POSTORA/actions/runs/45374604852) Deno lockfile remote integrity mismatch; [44646409690](https://github.com/lolotam/POSTORA/actions/runs/44646409690) Postgres `youtube_refresh_lease.sql` L9 race3 and contract checks), `2` cancellations. Feature-branch pushes (`n=122`): latest outcome `82` successes, `13` failures, `27` cancellations; attempt-1 outcome `80` successes, `15` failures, `27` cancellations.
- **Reruns (`run_attempt = 2`, `n=7`)**: `6` passed on retry (`4` PR, `2` push) after attempt-1 failures in `Postgres baseline plus delta` (3), `Vitest shard 1/2` (2: [46523720398](https://github.com/lolotam/POSTORA/actions/runs/46523720398) test/loopback `ECONNREFUSED`, [46200192179](https://github.com/lolotam/POSTORA/actions/runs/46200192179) transient OpenSSL cipher failure in `npm ci`), and `Deno service and publishing suites` (1); `1` PR rerun ([44496628746](https://github.com/lolotam/POSTORA/actions/runs/44496628746)) failed again on `Lint/i18n: no regressions`.
- **Browser workflow (`n=287` in window, `281` attempt 1, `6` rerun on `run_attempt = 2`)**: Latest outcome `191` successes, `11` failures, `85` cancellations; attempt-1 outcome `188` successes, `14` failures, `85` cancellations (`3` attempt-1 failures passed on retry, `2` failed again, `1` cancelled run stayed cancelled).
- **Failure breakdown (`42` failed CI runs / `57` failed jobs)**: `Lint/i18n: no regressions` (23), `Deno service and publishing suites` (9, plus 9 `Deno service proxy and MCP`), `Postgres baseline plus delta` (6), `Vitest shard 2/2` (3) and `Vitest shard 1/2` (1, plus 4 `npm run test`; e.g. [46710197054](https://github.com/lolotam/POSTORA/actions/runs/46710197054) hit the `2026-12-01` date-sensitive reschedule test fixed in PR #559), and `npm run typecheck` (2).

### Resource spot checks, tradeoffs, and limitations

- **Vitest shard memory (`10` jobs across the `5` timing runs)**: On `ubuntu-24.04` runners (`15,701–15,983 MiB` RAM; `14,305–14,804 MiB` available pre-test via `free -m`), GNU `time` single-process peak RSS was `1,354,540–1,394,116 KB` (`1,322.8–1,361.4 MiB`, elapsed `2:40.22–4:12.67`) on `Vitest shard 1/2` (e.g. job [143033513009](https://github.com/lolotam/POSTORA/actions/runs/46756540437/job/143033513009)) and `521,780–561,656 KB` (`509.6–548.5 MiB`, elapsed `2:15.33–2:31.74`) on `Vitest shard 2/2` (e.g. job [143396478528](https://github.com/lolotam/POSTORA/actions/runs/46862877334/job/143396478528)). Zero OOMs occurred.
- **Cost and reliability tradeoffs**: Splitting Vitest and Deno cut core wall time by `1m 58s` (`-15.9%`) while increasing core runner minutes by `+0.62 min` (`+2.0%`, or `+0.25 min` / `+0.8%` excluding the post-baseline `Deno WhatsApp bridge and partner-api suites` job) due to repeated `npm ci` / setup and the two 3–6 s aggregate gate jobs. Remaining wall time is bounded by `Deno service and publishing suites` (`9.75–10.85 min`), not Vitest (`2.67–4.72 min` per shard).
- **Comparability limits**: All 5 rollout timing runs postdate PR #541 (2026-11-30), adding `19–30 s` (`0.32–0.50` min) of Deno bridge coverage not present at baseline (shown both ways above). All `5` rollout CI runs mixed `ubuntu-24.04` image revisions (`51/60` jobs on `20261122.23.1`, `9/60` on `20261129.29.1`: `1` job each in `#569`, `#568`, `#566`, `#563`, and `5` jobs in `#565`), rollout browser runs split `6/10` on `20261122.23.1` (`#569`, `#566`, plus 1 job each in `#568`, `#565`) vs. `4/10` on `20261129.29.1` (`#563`, plus 1 job each in `#568`, `#565`), and baseline CI runs (`35` jobs) used earlier revisions (`29/35` on `20261111.370.1`, `6/35` on `20261111.127.1`; only `43670153330` was single-image). Because `0/5` rollout CI runs were single-image, pure-image `n=5` sub-cohorts do not exist; however, critical-path `Deno service and publishing suites` durations overlapped across rollout images (`585 s` and `651 s` on `20261122.23.1` vs. `599–609 s` on `20261129.29.1`), and `Vitest shard 2/2` on `20261129.29.1` with `0` swap (`46844507521`: `165 s`, `528,904 KB` RSS) matched the `3,071 MiB`-swap jobs (`160–176 s`, `521,780–561,656 KB`; `46784585036` `Vitest shard 2/2` on `20261129.29.1` also reported `3,071 MiB` swap). The rollout-vs-baseline image change and unpinned package-cache warmth remain comparability limits. GNU `time` peak RSS measures the `npm`/`vitest` process rather than the full worker process tree. Additional post-checkpoint runs (`208` CI runs from `2026-12-02T21:00:00Z` through `2026-12-04T14:50:54Z`) were excluded to preserve the `2026-12-02` Asia/Kuwait rollout-to-checkpoint window.
