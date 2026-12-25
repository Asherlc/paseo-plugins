# Cheapskate for Paseo

Select **Cheapskate** as your provider and model, or use `cheapskate/cheapskate` in the CLI. The chat stays on that model while Cheapskate uses your existing Paseo providers in the order you configure.

## Install and configure

Requires Paseo 0.16.1 or newer. Enable plugins in Paseo, then install on your daemon host from the registry:

```sh
paseo plugin install asherlc/cheapskate
```

To install directly from the repository instead, point at this package's directory in the `paseo-plugins` monorepo:

```sh
paseo plugin install git:Asherlc/paseo-plugins:plugins/cheapskate
```

If you installed Cheapskate from a local directory or directly from the former `Asherlc/cheapskate` Git repository, repoint it to the new source above. Back up your saved chains before removing or reinstalling the plugin, because removing it discards those settings.

Open **Settings → Plugins → Cheapskate** on that host. Select **Add backend**, choose a provider and a model, then arrange the entries in the order Cheapskate should try them. Save to apply the chain. The pickers use that host’s catalog. If a saved provider or model becomes unavailable, its entry stays in the chain until you replace or remove it.

Use **Check chain** to see which models are listed and how the selected source backend’s permission mode maps to each fallback. The check uses provider defaults and makes no model requests. Account access and remaining quota are determined when a backend runs a turn.

Choose a **Source backend** and **Source permission mode** in the check results, then set **Explicit mode** on a fallback. Cheapskate uses that mapping when it cannot find a safe automatic match. The destination starts with its own provider defaults. A Cursor fallback to OpenCode's `build` or `free-build` mode carries over the current **Auto-accept** setting when OpenCode offers the toggle. A chat started from an unrestricted mode (Codex Full access, Claude Bypass, or Command Code Bypass) starts OpenCode Build with Auto-accept on. Changing from either OpenCode build mode to another mode turns off Auto-accept. Choose a mode with appropriate restrictions for that backend and click **Save**. Select **Automatic** to clear a mapping. If a saved mode becomes unavailable, choose a mode the provider still offers. Removing a backend clears its mappings when you save.

Use **Add chain** to give another route its own name, backends, and routing policy. Saved chains appear as separate models under the Cheapskate provider. Each named chain keeps its CLI model ID when renamed. The settings screen shows that ID beside its name. If a chain’s first eligible backend uses different permission modes, the draft offers a picker for that chain’s modes.

## Composer controls

You can send instructions while a backend is working. Claude, Codex, and OpenCode take them straight away, while other backends get them when they finish. After Stop, an unsent instruction goes with your next message.

Cheapskate shows the primary backend's thinking levels, permission modes, and provider controls in a draft. A running chat shows the controls of its active backend. You can change the permission mode while a backend is responding. Cheapskate keeps the turn running and asks the backend to switch modes through the host's Paseo CLI. The provider determines when the change takes effect. For Codex, it applies on the next turn. Auto-accept can also be changed during a response. Other controls can be changed between turns. If you stop a turn, Cheapskate asks the backend to stop too and keeps the same session when Paseo confirms the backend is idle. When you change settings between turns, Cheapskate tries to update the same backend in place and keeps the session when Paseo confirms the change; otherwise it starts a new session with recent context.

Select the backend name next to the composer to see the reason for the latest switch. **Try primary again** queues the first choice for the next message. Cheapskate checks permission compatibility and runs the ordinary fallback chain if that backend fails.

On failover, Cheapskate uses the nearest available thinking level and a known equivalent or stricter permission mode. It skips a backend whose policy cannot preserve the selected restrictions. The timeline shows the backend and settings selected for the attempt. After a plugin reload, opening a Cheapskate draft populates the catalog used by CLI commands that specify a mode.

Command Code's Plan, Standard, Accept Edits, and Bypass modes match automatically with Claude and OpenCode. Command Code's Don't Ask and Cursor's modes need an explicit mapping. Codex's sandboxed modes match Plan in Claude and OpenCode, but need an explicit mapping for Command Code.

When creating an agent, you can request a native permission mode from any eligible backend in the selected chain. For example, `build` can start on OpenCode in a Cursor-first chain. An earlier backend can run if it supports a safe mapping for that mode or you configured an explicit mapping. If the selected chain has no backend offering the requested mode, Cheapskate reports an error.

## What happens when a model fails

Cheapskate switches to the next compatible backend after a provider reports an ordinary failed turn, rejects a message before the turn starts, or cannot start its backend. It also switches on quota and rate-limit failures, oversized tool-call grammars, and OpenCode’s compaction summary output limit. Provider overload failover is opt-in. Invalid requests, permission or identity mismatches, lost timelines, local setup or handoff errors, and delivery timeouts stop the turn. If an ordinary provider failure happens after a tool has run, Cheapskate stops and asks you to check prior work before continuing. Quota, rate-limit, grammar, and compaction failover keep their existing behavior. Each backend is tried once in a turn. A successful backend handles subsequent turns until it fails or is removed from the chain. Settings changes take effect on the next turn. If a turn is stopped after output or settings change between turns, Cheapskate keeps the same backend session when Paseo confirms it is safe; otherwise it starts a new session with recent context.

After sending a prompt, Cheapskate allows 60 seconds for a backend to produce meaningful output. Codex `gpt-6-luna` gets 180 seconds. Text, reasoning, tool calls, permission requests, or a terminal event disarm the timer. If the backend stays silent, Cheapskate asks Paseo to stop it before trying the next backend; if stopping fails, the turn ends to avoid duplicate work.

If a failure includes an explicit retry delay or time with a timezone, Cheapskate records it for that backend in the chat and shows it in the routing details. It skips that backend until the reported time. Turn on **Return after quota reset** to try an earlier eligible backend on the first new message after its known reset. Cheapskate makes no background probes. A manual retry also honors a reported wait.

Set **Billing policy** per chain. **Ask before paid or unclassified** presents a **Use once** or **Skip backend** choice in the chat before sending the message to a backend that may charge. **Free only** uses only backends you’ve marked **Free**. Billing classifications apply to the account configured on this host. Existing chains keep **Allow configured backends**, and new chains default to **Ask**. The approval applies to one backend attempt on one message. Tool permissions still follow the selected backend mode.

Open a turn’s **Routing receipt** to see which backend answered, which were skipped and why, any reported reset time, and token and cost totals when Paseo makes them available for that turn.

When Cheapskate starts a new backend mid-conversation, it forwards the latest message and attachments in full. It fits earlier user and assistant messages and tool activity into the destination model’s context budget. For long conversations, it keeps recent messages and uses shorter excerpts of older exchanges, prioritizing user requirements. Cheapskate estimates model input size from text and uses a conservative budget when the provider does not report a context window. Historical text has common access tokens and private-key blocks masked. The backend starts its own native session in the same workspace and can inspect edits already made there. Credentials, billing, and tool approvals follow the configured backend. Provider-specific slash commands, steering, and rewind are outside the shared model interface.

Cheapskate saves up to 300 recent timeline items, a bounded archive of earlier handoff context, and the backing agent ID in `plugin-data/cheapskate` under the daemon's Paseo home. For older saved sessions, it can recover additional context from the Paseo timeline if that history is still available. Chat excerpts can contain sensitive information. Configure only backends that may receive that context.

## Usage totals

Use **Settings → Plugins → Cheapskate → View usage** for all-time token totals on the current host. Rows group by provider ID and canonical model ID. Each row shows input, cached input, and output sums with completed turn and missing token counts. A dash marks a field that was never reported. Each completed backend turn is counted once, even when the chat turn is canceled afterward. Skipped and failed attempts are not counted. An unchanged usage snapshot without a turn usage report counts as missing because it may belong to a previous turn.

Totals cover new turns from when usage tracking began. Earlier turns are not included. The data lives in `plugin-data/cheapskate/usage.sqlite` under the daemon's Paseo home, separate from routing settings, chat data, and archives. Each host keeps its own totals. Use **Refresh** in the dialog to reload.

## Development

```sh
npm ci
npm run typecheck
npm test
paseo plugin reload cheapskate
```

## CI and releases

GitHub Actions runs typechecking, tests, and a package dry run on pull requests and
pushes to `main` that change Cheapskate or its release workflow. Each passing push of those changes automatically increments the patch
version in `package.json` and `package-lock.json`, pushes a `v` tag, and publishes
a GitHub release with generated notes. The version commit uses `[skip ci]` to
avoid starting another release. Do not bump the version manually for patch releases.

After releasing, CI opens a version-specific submission issue in
[`getpaseo/plugins`](https://github.com/getpaseo/plugins), pinned to the release
commit. Marketplace publication still requires Paseo's review and approval.
This keeps the existing Git distribution; no npm publishing credential is needed.

Set the **`MARKETPLACE_TOKEN`** Actions secret in this repository before the first
release. Use a dedicated classic GitHub personal access token with only
`public_repo` scope, owned by the listing author, so it can open issues in the
public registry repository. The built-in `GITHUB_TOKEN` is restricted to this
repository and cannot submit there. Registry intake recognizes the issue's
`Source` section and applies the submission label, so the token does not need
collaborator access to the registry.

If submission fails, fix the credential or service error and choose **Re-run failed
jobs** in Actions. The marketplace job reuses the completed release and skips an
issue with the same title, including closed issues. Re-running all jobs also
reuses the tag when it belongs to the original source revision. The workflow can
be started manually on `main` to make a new patch release without another source
change. If `main` moves while a release runs, its atomic push fails; the next
push's run checks and releases the newer revision.
