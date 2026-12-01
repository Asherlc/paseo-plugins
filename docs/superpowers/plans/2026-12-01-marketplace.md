# Marketplace automation implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans and track the steps as work progresses.

**Goal** Submit every current and future Paseo plugin from this repository to the reviewed Marketplace.

**Architecture** One default-branch GitHub Actions workflow discovers, verifies, and submits pinned Git folders. The existing Cheapskate release calls the same workflow for its versioned release.

**Tech stack** GitHub Actions, Git, GitHub CLI, Python standard library, and existing npm checks.

**Spec** [Marketplace design](../specs/2026-12-01-marketplace-design.md)

## Constraints and review focus

- Give the Marketplace credential to registry API steps, with package validation in a separate step.
- Use the latest associated submission or approved artifact for content comparison and exact source URLs for deduplication.
- Compare plugin and shared contents. An unrelated commit skips the plugin, and a revert is eligible after a different revision.
- Check pending and known legacy issues and retain the Cheapskate release pin.
- Record each package outcome independently. A failed check prevents submission for that package.

### Generate and publish candidates

- [ ] Add `.github/scripts/test_marketplace.py` and verify that a missing script fails the tests.
- [ ] Add `.github/scripts/marketplace.py` with `plan`, `check`, and `submit` workflow phases. Use `plugins/*/paseo-plugin.json` discovery, sorted issue history from `getpaseo/plugins`, pinned source URLs, and legacy listing fallback. Include one case each for new plugin, unrelated change, shared change, revert, and exact duplicate.
- [ ] Check with `python3 -m unittest discover -s .github/scripts -p 'test_*.py'`.

### Run the workflow on main

- [ ] Add `.github/workflows/marketplace.yml` with a dry-run dispatch option, serialized default-branch runs, and a reusable release invocation. Keep dependency installs and package checks outside credential-bearing steps.
- [ ] Route the Cheapskate release job into the shared workflow, and remove the Devices-only Marketplace job. Preserve each plugin’s existing checks and release behavior.
- [ ] Verify with `actionlint`, then run the same candidate planner and package checks against the live registry locally before the first merge. GitHub enables manual dispatch after the workflow exists on its default branch.
- [ ] Open and merge the Marketplace PR. Monitor its first run, then verify the registry issue or existing listing for every current plugin.
- [ ] Prepare sample-data screenshots for the visual plugins that need media. Report listings awaiting review or media.
