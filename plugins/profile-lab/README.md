# Profile Lab

A server-only Paseo plugin that uses published code-review scores to choose which challengers to try, then runs matched confirmation with the upstream ReviewBench scorer. Automatic mode changes the saved profile when confirmation clears your quality, cost, and latency policy. It monitors the change and rolls back on confirmed regressions.

## Run the isolated demonstration

Requires Node 22.18+ (native TypeScript stripping and SQLite) or newer. Profile Lab requires Paseo 0.22.4 or newer for projectless workspaces.

```sh
cd plugins/profile-lab
npm ci --ignore-scripts
npm run typecheck
npm test
npm run dry-run
```

The demonstration runs the real scheduler, pinned starter suite and scorer with explicitly fake inference and a memory profile store. It writes SQLite and a report under a fresh temporary directory, never connects to Paseo or a model, and makes no profile changes. Forty simulated inference jobs exercise screening and the larger independent confirmation batch. The report records that automatic mode would promote. `--home /tmp/my-profile-lab-demo` reuses isolated state and demonstrates restart deduplication.

## Background installation

Install this package by directory (`paseo plugin install /absolute/path/to/plugins/profile-lab`) or Git (`paseo plugin install git:Asherlc/paseo-plugins:plugins/profile-lab --ref main`). Managed Git installation runs the manifest's locked dependency preparation; local installation uses the dependencies installed above. Enable the host's root `pluginsEnabled` switch if necessary. The plugin starts with the daemon, including when no app is connected; it needs no first agent turn to initialize.

Place host configuration at `$PASEO_HOME/plugin-data/profile-lab/config.json` (normally `~/.paseo/plugin-data/profile-lab/config.json`). `PROFILE_LAB_HOME` overrides that entire directory. Copy `config.example.json` there, replace its illustrative profile ID and absolute paths, and select actual IDs from the host's provider catalogs. No user-specific model IDs, credentials, profile IDs, results or private fixtures are bundled.

- `endpoint` is the direct loopback `ws://` WebSocket URL of this same daemon, ending in `/ws`. Remote, TLS-proxy and routed endpoints are refused. It is explicit to avoid silently connecting to a different host. Before launching, the service verifies `hosts.list().self.serverId` against the hosting daemon's local `server-id` file; another host is refused because its sessions would lack this plugin's isolation hooks. `passwordEnv` optionally names an environment variable containing its password.
- `publishedScores` reads existing Kodus balanced and Ironbee report scores. Map full Paseo `provider/model` IDs to rows on each board, using `model@tier` for Ironbee. An exact mapping identifies the published model, while the evidence records the different harness, route and effort. These lookups do not launch an agent. Kodus refreshes every six hours and can use a verified cache for up to seven days on refresh failure. Ironbee uses a commit and digest pinned in the adapter. To replay an offline snapshot, specify its local `path` and `sha256` under `snapshot`. A failed source logs a diagnostic, and the remaining evidence can still order the queue.
- `reviewBench` selects a pinned checkout of [GitHub ReviewBench](https://github.com/review-bench/ReviewBench), named public cases, approved reviewers, and the host's approved judge. Profile Lab delegates grading to ReviewBench's upstream judge. Its API calls use the configured host-local credential. The upstream case changes and judge output stay out of this repository. See the setup below.
- Optional `suites` pins local fixture files by SHA-256. The bundled public synthetic suite is for smoke tests and cannot be used to promote a live profile. Keep private suites local and restrict each private case's `allowedProviders`. Every reference member, incumbent and challenger must be approved by both role and fixture. The public ReviewBench judge only receives public cases.
- `protectedPaths` includes the installed plugin directory, all original copies of hidden fixtures/validators, and any other local grading assets. The service additionally protects its state database, configuration and loaded fixture directories. Do not place run directories inside protected directories.
- Each role selects one existing saved `profileId`, a `suiteId`, approved provider IDs and a named `permissionBoundary`. Role IDs and managed profile IDs must be unique.
- `challengers[roleId]` supplies explicitly authorized provider/mode/feature/options templates. Omit `model` to enumerate selectable installed models; `modelPrefix` narrows enumeration to a literal ID prefix. Catalog refresh happens on cadence, and changed model/control/provider configurations receive a new fingerprint. No provider or cross-harness permission mapping is inferred. A shared boundary label scopes templates; the daemon also checks known native permission ranks and the Codex sandbox ceiling using Cheapskate's conservative mapping rules. Unknown cross-harness controls are refused. Entering OpenCode plan across providers requires explicit `options: {"permission":"deny","auto_accept":false}`. Use plan/read-only templates for review roles.
- The complete launch includes provider, model, mode, thinking, feature values, provider-native options and the saved system prompt. Profile IDs, names, notes and other unrelated fields survive changes. Runs add the same evaluation isolation envelope for every arm.

The example uses automatic mode. Missing or invalid configuration logs a failed tick and performs no work. There are no routine approval prompts; authentication, quota and timeout failures are persisted and retried within policy. Set up provider authentication once through the provider's supported login flow. Unavailable accounts cannot be repaired by this plugin.

## ReviewBench setup

Use the checkout revision in `config.example.json` and install upstream dependencies inside that checkout. Keep the evaluation checkout private to the host process and include its path in `reviewBench[].directory`.

```sh
git clone https://github.com/review-bench/ReviewBench.git /path/to/ReviewBench
cd /path/to/ReviewBench
git checkout --detach 4055596a2bfa9e933a086e5311116f8b1c2b118a
npm ci --ignore-scripts
```

Set `judge.provider` and `judge.model` to an approved tool-capable judge supported by the [upstream CLI](https://github.com/review-bench/ReviewBench/blob/4055596a2bfa9e933a086e5311116f8b1c2b118a/docs/JUDGING.md). Save its key in a host-local file readable only by the daemon user and point `judge.apiKeyFile` at it. Profile Lab passes that credential only to the sandboxed judge process and denies reviewer access to the file. Set `judge.reserveUsd` to your per-review judge allowance. The same judge scores both profiles, and its cost stays separate from the profile comparison.

To inspect a pair of published scores without running reviewers or a judge:

```sh
node server/cli.ts --home /path/to/profile-lab --published \
  --incumbent 'opencode/your-glm-model-id' --challenger 'claude/claude-sonnet-5-5'
```

## Policy and evidence

Published results are compared within each board. A favorable result moves a candidate up the queue, and disagreement is recorded with the sources and their reported costs. A clear cost advantage breaks ties within the same quality tier when the measurements use the same billing basis. `maxCandidatesPerDiscovery` caps how many comparisons start at once. An upstream suite may use a single local confirmation batch. If it has a screening partition, an opt-in `publishedScreening.minScoreDelta` can waive that first batch when comparable published scores consistently clear the configured gap and the role has a single reviewer baseline. Express the gap as a fraction, such as `0.08` for eight F2 points. Committee comparisons with a screening partition keep their local screening. All promotions require the local matched confirmation, including when public results strongly favor the challenger.

`minMatched` is the minimum successful paired confirmation count. A challenger must meet the absolute recall and noise gates, keep or improve material and high-severity recall, and stay within cost and latency limits. It must also improve recall or reduce cost by the configured minimum. Ties, missing required usage, and uncertain scoring hold the incumbent. Published cost gives context for what to try. Promotion uses observed reviewer usage on your host. Checks against the same cases can test repeatability. Use more independent cases for higher-risk roles.

For high-risk review, add `referenceCommittee` to the role: an array of two to eight complete launch configurations. Each member runs independently on exactly the same inputs and authorization policy, with its own persisted job and inference budget charge. Strict structured findings are combined by exact canonical deduplication, then scored as a committee. This deliberately counts semantically duplicate but differently expressed findings as noise. A candidate must clear the same gates against **both** the saved incumbent and the committee. It never promotes a committee implicitly or replaces an unrelated saved profile. For Opus versus Codex/GLM/DeepSeek, configure those discovered provider/model IDs as the reference members and the approved Opus template as the challenger. Rollback restores the actual saved incumbent snapshot.

A promoted profile is monitored on the confirmation partition against its incumbent snapshot. Two confirmed regression batches, or `rollbackFailures` batches with more operational failures or unusable scoring outputs than the incumbent, restore the prior launch settings automatically. Manual edits suspend that comparison rather than undoing human work. Monitoring jobs take priority over new discovery. Monitoring and discovery share the configured budget, so exhaustion delays both until allowance returns.

`periodRunLimit` and `periodCostLimit` cover a rolling `periodMs`. Every reviewer attempt reserves a run and `reserveCostPerRun`, including retries and each committee member. ReviewBench judging has its own reservation and stays out of the profile's observed cost comparison. One judge invocation can issue several provider calls. Unknown outcomes retain reservations across restart, and known reviewer cost overages reduce future allowance. `tickRunLimit` limits review launches per tick. The scheduler runs one reviewer at a time. Reservations limit scheduling and can differ from the actual vendor bill. The scheduler records retries, inference costs, optional allowance costs and available tokens separately.

## Pause and history

```sh
node server/cli.ts --home /path/to/profile-lab --check
node server/cli.ts --home /path/to/profile-lab --pause
node server/cli.ts --home /path/to/profile-lab --resume
node server/cli.ts --home /path/to/profile-lab --history
```

The service reads configuration every 30 seconds. The CLI pause commands use an independent marker and leave policy edits intact. A policy with `paused: true` stays paused until that setting is changed. It also checks for pause or any policy/configuration change between individual launches and before mutations. Already running inference is allowed to finish. Disabling the plugin stops future ticks; cleanup waits for the bounded active tick. SQLite under `state/evaluations.sqlite` retains jobs, individual attempts, outputs, immutable snapshots and plain-language audit reasons. Profile Lab retains pinned inputs under `runs/` and passes the input directly in the prompt. Each attempt uses a fresh projectless background workspace. Archiving the agent and workspace leaves the project list unchanged. `--history` shows the latest thirty audit events. Local results contain model outputs: treat them as private. Keep history according to your local retention policy; automatic history pruning is not implemented.

## Isolation and configuration concurrency

Production evaluation currently requires macOS `sandbox-exec`. The `agent.open.before` hook refuses other platforms and providers without launch-wrap support. The OS denies reads/writes to configured grading assets and daemon credentials/runtime, outbound loopback and Unix-socket access (with a narrow exception for the macOS system DNS resolver), and connections to the configured daemon TCP port across addresses. Apple Events are denied. It strips injected plugin tools/MCP servers, and automatically denies permission requests. Providers receive the review brief, diff, context, response contract, and saved system prompt. The scoring truth stays local and the bundled inputs are public. Approve providers deliberately before adding private fixtures. This is filesystem/process isolation, not a defense against an approved provider retaining prompts or a model memorizing public fixtures. A customized provider that forwards execution elsewhere requires separate isolation review.

The supported SDK in 0.22.4 exposes `client.config.get()` and `client.config.patch({agentProfiles})`. This is the mechanism used, verified against an isolated installed daemon; no private Paseo imports or direct live config-file writes are used. It preserves all other profiles and checks the entire managed snapshot immediately before and after mutation. A persisted intent makes restart reconciliation idempotent.

**SDK limitation:** profile updates replace an array and provide no revision/CAS precondition. Immediate double reads detect ordinary concurrent edits, and post-verification detects later changes, but an edit arriving inside the final read/write window can still be overwritten, including an unrelated profile edit. Do not run another profile-writing automation concurrently. Full atomic preservation requires an upstream revision-aware config update API. This version cannot promise that stronger guarantee.

## Verification

The automated tests cover published-source comparisons and caching, ReviewBench score mapping, discovery order, screening bypass, promotion, ties, rollback, budget and permission handling, retry/restart accounting, committee aggregation, uncertainty and human edits. `test/installed-sdk.ts` is opt-in integration verification. It requires two sentinel test profiles and runs automatic promotion and rollback through the actual SDK with deterministic inference. Set `PROFILE_LAB_ISOLATED_SDK_TEST=1` and `PROFILE_LAB_TEST_ENDPOINT` only for an isolated daemon seeded with the fixture IDs in that file.

During development, package loading/background scheduling and SDK profile promotion/rollback were verified on a separate daemon home under `/tmp`. Live profiles were not changed. A real Sonnet 5.5 Plan session also completed under the production isolation envelope, recorded usage, and produced a valid counterexample for the planted access regression. The scorer credited the defect and penalized a duplicate finding. The smoke budget allowed one run and no promotion. The scorer version is part of the suite fingerprint, so rubric revisions invalidate comparisons.

Contracts checked against the [plugin reference](https://paseo.sh/docs/plugins/reference), [SDK reference](https://paseo.sh/docs/sdk/reference) and [agent profile documentation](https://paseo.sh/docs/agent-profiles), plus the installed 0.22.4 TypeScript definitions. Where web documentation describes newer features, the installed SDK contract wins.
