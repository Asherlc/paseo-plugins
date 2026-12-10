# Profile Lab

A server-only Paseo plugin that regularly evaluates named saved profiles and automatically changes their launch settings when matched evidence clears policy. No manual grading, per-run interaction or promotion approval is involved in automatic mode. It is separate from Cheapskate: evaluation changes future profile selections; Cheapskate reacts to quota failures inside a turn.

## Run the isolated demonstration

Requires Node 22.18+ (native TypeScript stripping and SQLite) or newer. The installed Paseo daemon used for verification was 0.19.1.

```sh
cd plugins/profile-lab
npm ci --ignore-scripts
npm run typecheck
npm test
npm run dry-run
```

The demonstration runs the real scheduler, pinned starter suite and scorer with explicitly fake inference and a memory profile store. It writes SQLite and a report under a fresh temporary directory, never connects to Paseo or a model, and makes no profile changes. Forty actual inference jobs exercise screening and the larger independent confirmation batch. The report records that automatic mode would promote. `--home /tmp/my-profile-lab-demo` reuses isolated state and demonstrates restart deduplication.

## Background installation

Install this package by directory (`paseo plugin install /absolute/path/to/plugins/profile-lab`) or Git (`paseo plugin install git:Asherlc/paseo-plugins:plugins/profile-lab --ref adaptive-profile-evals`). Managed Git installation runs the manifest's locked dependency preparation; local installation uses the dependencies installed above. Enable the host's root `pluginsEnabled` switch if necessary. The plugin starts with the daemon, including when no app is connected; it needs no first agent turn to initialize. Do not publish this branch to the registry as part of development.

Place host configuration at `$PASEO_HOME/plugin-data/profile-lab/config.json` (normally `~/.paseo/plugin-data/profile-lab/config.json`). `PROFILE_LAB_HOME` overrides that entire directory. Copy `config.example.json` there, replace its illustrative profile ID and absolute paths, and select actual IDs from the host's provider catalogs. No user-specific model IDs, credentials, profile IDs, results or private fixtures are bundled.

- `endpoint` is the direct loopback `ws://` WebSocket URL of this same daemon, ending in `/ws`. Remote, TLS-proxy and routed endpoints are refused. It is explicit to avoid silently connecting to a different host. Before launching, the service verifies `hosts.list().self.serverId` against the hosting daemon's local `server-id` file; another host is refused because its sessions would lack this plugin's isolation hooks. `passwordEnv` optionally names an environment variable containing its password.
- `suites` pins every local fixture file by SHA-256. Relative paths resolve against the host configuration directory. Keep private suites local; restrict each private case's `allowedProviders`. Every reference member, incumbent and challenger must be approved by both role and fixture.
- `protectedPaths` includes the installed plugin directory, all original copies of hidden fixtures/validators, and any other local grading assets. The service additionally protects its state database, configuration and loaded fixture directories. Do not place run directories inside protected directories.
- Each role selects one existing saved `profileId`, a `suiteId`, approved provider IDs and a named `permissionBoundary`. Role IDs and managed profile IDs must be unique.
- `challengers[roleId]` supplies explicitly authorized provider/mode/feature/options templates. Omit `model` to enumerate selectable installed models; `modelPrefix` narrows enumeration to a literal ID prefix. Catalog refresh happens on cadence, and changed model/control/provider configurations receive a new fingerprint. No provider or cross-harness permission mapping is inferred. A shared boundary label scopes templates; the daemon also checks known native permission ranks and the Codex sandbox ceiling using Cheapskate's conservative mapping rules. Unknown cross-harness controls are refused. Entering OpenCode plan across providers requires explicit `options: {"permission":"deny","auto_accept":false}`. Use plan/read-only templates for review roles.
- The complete launch includes provider, model, mode, thinking, feature values, provider-native options and the saved system prompt. Profile IDs, names, notes and other unrelated fields survive changes. Runs add the same evaluation isolation envelope for every arm.

The example uses automatic mode. Missing or invalid configuration logs a failed tick and performs no work. There are no routine approval prompts; authentication, quota and timeout failures are persisted and retried within policy. Set up provider authentication once through the provider's supported login flow. Unavailable accounts cannot be repaired by this plugin.

## Policy and evidence

Every cadence replays a small pinned screening partition with fresh isolated sessions. Passing challengers receive a larger disjoint confirmation partition with repeated runs. Screening and confirmation must both pass; ties keep the incumbent. `minMatched` is the minimum successful paired confirmation count. Recall and severity use total expected defects and severity weights, so clean controls cannot inflate recall. Noise is mean false-positive findings per case. A challenger cannot reduce recall or increase noise, and must satisfy absolute recall/noise gates, cost and latency ratios, and a minimum recall or cost improvement. Missing inference cost blocks promotion when `requireCost` is true.

This is an explicit conservative policy, not a claim of statistical significance: repeated fixtures test repeatability, not independent new tasks. Increase the independent private case set and minimum matched count for higher-risk roles. The public suite is representative executable scaffolding, not sufficient evidence for universal review quality. The scorer accepts concrete JSON counterexamples and checks trusted behavior validators; it never executes model text. Free-form, malformed or unsupported evidence is uncertain and triggers independent confirmation, then holds the incumbent if uncertainty remains. There is no model judge in the starter scorer. Private finite probe tables are supported; unsupported inputs remain uncertain.

For high-risk review, add `referenceCommittee` to the role: an array of two to eight complete launch configurations. Each member runs independently on exactly the same inputs and authorization policy, with its own persisted job and inference budget charge. Strict structured findings are combined by exact canonical deduplication, then scored as a committee. This deliberately counts semantically duplicate but differently expressed findings as noise. A candidate must clear the same gates against **both** the saved incumbent and the committee. It never promotes a committee implicitly or replaces an unrelated saved profile. For Opus versus Codex/GLM/DeepSeek, configure those discovered provider/model IDs as the reference members and the approved Opus template as the challenger. Rollback restores the actual saved incumbent snapshot.

A promoted profile is monitored on the confirmation partition against its incumbent snapshot. Two confirmed regression batches, or `rollbackFailures` batches with more operational failures or unusable scoring outputs than the incumbent, restore the prior launch settings automatically. Manual edits suspend that comparison rather than undoing human work. Monitoring jobs take priority over new discovery. Monitoring and discovery share the configured budget, so exhaustion delays both until allowance returns.

`periodRunLimit` and `periodCostLimit` cover a rolling `periodMs`. Every inference attempt, including retries and every committee member, reserves a run and `reserveCostPerRun` before execution. Unknown outcomes retain reservations across restart. Known cost overages reduce future allowance. `tickRunLimit` limits launches per tick. `concurrency` is an upper bound: this version executes one inference at a time, including committee members. Reservation is a scheduling allowance, not an enforceable vendor billing ceiling; one run can exceed its reservation. Retries, inference costs, optional allowance costs and available tokens are stored separately. Missing metrics remain absent, never fabricated as zero cost.

## Pause and history

```sh
node server/cli.ts --home /path/to/profile-lab --check
node server/cli.ts --home /path/to/profile-lab --pause
node server/cli.ts --home /path/to/profile-lab --resume
node server/cli.ts --home /path/to/profile-lab --history
```

The service reads configuration every 30 seconds. It also checks for pause or any policy/configuration change between individual launches and before mutations. Already running inference is allowed to finish. Disabling the plugin stops future ticks; cleanup waits for the bounded active tick. SQLite under `state/evaluations.sqlite` retains jobs, individual attempts, outputs, immutable snapshots and plain-language audit reasons. `runs/` contains only inputs; sessions/workspaces are archived after each attempt. `--history` shows the latest thirty audit events. Local results contain model outputs: treat them as private. Keep history according to your local retention policy; automatic history pruning is not implemented.

## Isolation and configuration concurrency

Production evaluation currently requires macOS `sandbox-exec`. The `agent.open.before` hook refuses other platforms and providers without launch-wrap support. The OS denies reads/writes to configured grading assets and daemon credentials/runtime, outbound loopback and Unix-socket access (with a narrow exception for the macOS system DNS resolver), and connections to the configured daemon TCP port across addresses. Apple Events are denied. It strips injected plugin tools/MCP servers, and automatically denies permission requests. Models receive only brief/diff/context and the response contract. No proprietary input is bundled. Providers receive the full review input and saved system prompt; approve providers deliberately before adding private fixtures. This is filesystem/process isolation, not a defense against an approved provider retaining prompts or a model memorizing public fixtures. A customized provider that forwards execution elsewhere requires separate isolation review.

The supported SDK in 0.19.1 exposes `client.config.get()` and `client.config.patch({agentProfiles})`. This is the mechanism used, verified against an isolated installed daemon; no private Paseo imports or direct live config-file writes are used. It preserves all other profiles and checks the entire managed snapshot immediately before and after mutation. A persisted intent makes restart reconciliation idempotent.

**SDK limitation:** profile updates replace an array and provide no revision/CAS precondition. Immediate double reads detect ordinary concurrent edits, and post-verification detects later changes, but an edit arriving inside the final read/write window can still be overwritten, including an unrelated profile edit. Do not run another profile-writing automation concurrently. Full atomic preservation requires an upstream revision-aware config update API. This version cannot promise that stronger guarantee.

## Verification

The automated tests cover discovery and catalog changes, actual SDK adapter serialization, promotion, ties, rollback, budget and permission handling, retry/restart accounting, committee aggregation, uncertainty and human edits. `test/installed-sdk.ts` is opt-in integration verification: it refuses a daemon without exactly two sentinel test profiles, then runs automatic promotion and rollback through the actual SDK with deterministic inference. It never launches paid models. Set `PROFILE_LAB_ISOLATED_SDK_TEST=1` and `PROFILE_LAB_TEST_ENDPOINT` only for an isolated daemon seeded with the fixture IDs in that file.

During development, package loading/background scheduling and SDK profile promotion/rollback were verified on a separate daemon home under `/tmp`. Live profiles were not changed. A real Sonnet 5.5 Plan session also completed under the production isolation envelope, recorded usage, and produced a valid counterexample for the planted access regression. The scorer credited the defect and penalized a duplicate finding. The smoke budget allowed one run and no promotion. The scorer version is part of the suite fingerprint, so rubric revisions invalidate comparisons. Nothing was published to the plugin registry.

Contracts checked against the [plugin reference](https://paseo.sh/docs/plugins/reference), [SDK reference](https://paseo.sh/docs/sdk/reference) and [agent profile documentation](https://paseo.sh/docs/agent-profiles), plus the installed 0.19.1 TypeScript definitions. Where web documentation describes newer features, the installed SDK contract wins.
