# Automatic Paseo Marketplace submissions

Submit every plugin in this repository to the Paseo Marketplace. The first run covers the existing collection. Later runs discover new plugins and submit changed revisions as they land on `main`. Paseo’s registry reviews and approves each submission before making it available to users.

## Workflow

Use one GitHub Actions workflow triggered by pushes to `main`, by manual dispatch on `main`, and by pull requests that edit the publisher. Manual dispatch supports a dry-run input. Pull requests run publisher tests with read-only permissions. Discover every `plugins/*/paseo-plugin.json` at the run’s source revision. Serialize submission runs so two jobs cannot post the same candidate in parallel. Compute the current source for each plugin from its own files and the repository-level `shared/` directory, which the existing workflows already treat as a common dependency.

Cheapskate follows its completed GitHub releases. Its existing release job creates a tag at a version-bump commit marked `[skip ci]`. Normal Marketplace discovery can backfill from the latest reachable release tag, and the release workflow invokes the same Marketplace workflow with its new pinned revision after a successful release. Both triggers check the full repository so a run that replaces a pending run still checks all plugins.

Reuse the existing `MARKETPLACE_TOKEN` and the registry’s GitHub intake. Limit that token to the step that posts the issues. Validate the candidate and run its existing package checks before submitting it. Report checks and submissions per plugin so a problem in one package can be followed up independently.

## Backfill and updates

Pin each submission to an immutable Git revision and include the plugin’s subdirectory in the Source URL. Discover prior submissions through the same registry issue history the existing Cheapskate and Devices jobs use. Match repository and plugin path before comparing revisions. Compare contents with the latest matching submission or approved pin. Submit unseen plugins and changes, including a revert after a different revision. Search for the exact candidate revision before posting so retries and overlapping main pushes are safe.

Create initial submissions for Devin attachments, Markdown annotations, and Storybook. Cheapskate and Devices already have Git-based listings with approved revisions. Keep those listings associated with their current sources and compare their pins and submission history against the repository. Use the manifest name and description for new issues and provide a valid default registry category so future plugins participate without a workflow edit.

Replace the duplicated Cheapskate and Devices submission logic with the shared workflow. Preserve their existing package checks, GitHub releases, and tag checks. The Marketplace submits pinned revisions from the default branch.

Land and run the publisher ahead of the Devin expansion so the initial submissions can enter review while the workspace features are being built.

## Registry acceptance

The public source and existing registry intake support Git folder URLs and pinned revisions. The registry can open review PRs for plugins whose screenshot or overview is still missing. A visual plugin needs a current interface image before approval. Existing declared media goes with its source. Prepare sample-data screenshots for the current visual plugins that lack them and report any listings still waiting on review.

## Acceptance checks

- A manual dry run discovers all current manifests and distinguishes initial submissions from unchanged existing entries.
- A new plugin needs only its normal files and manifest to join the workflow.
- A plugin-only change selects that plugin and a shared dependency change selects affected candidates.
- Rerunning against an already submitted revision posts zero duplicates.
- A revert after a different submitted revision is eligible using its own commit.
- A pull request run cannot use the publishing credential. The production workflow is restricted to the default branch.
- Verify the first production run and report the intake issue or existing listing for every current plugin.

## References

- [Paseo Marketplace publishing guide](https://paseo.sh/docs/plugins/publishing.md)
- [Registry review policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)
