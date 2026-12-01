# Devin workspace integration implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans and track the steps as work progresses.

**Goal** Preserve Devin attachment previews while adding workspace-linked review artifacts, DeepWiki, and Session Insights.

**Architecture** A Paseo workspace panel reads a shared session reference from workspace metadata. Server RPCs use the existing host settings to read Devin v3 and query DeepWiki over MCP. Attachment previews and draft insertion use the existing renderer and Paseo SDK.

**Tech stack** TypeScript, Paseo plugin SDK, React Native, TanStack Query, Zod, Devin v3, MCP.

**Spec** [Devin design](../specs/2026-12-01-devin-paseo-design.md)

## Constraints and review focus

- Preserve runtime ID `attachments-devin`, Git source folder `plugins/devin-attachments`, and settings ID `connection`.
- Scope all session calls by organization and session. Recognize an explicit Devin session link, and validate a manual preview link against the Devin preview domain.
- Keep token attachment restricted to Devin API and authenticated MCP origins. Public DeepWiki is an explicit choice.
- Preserve signed-attachment redirect behavior and older assistant messages.
- Use the Paseo composer SDK to append to an existing conversation draft. User actions send questions or generate insights. Drafts remain unsent.

### Link and view a session

- [ ] Test workspace metadata parsing, both session input forms, validated preview URLs, v3 response normalization, and cross-organization isolation.
- [ ] Register the Devin workspace panel and Command Center action. Store `devin.session` metadata through Paseo and expose the linked PRs, artifacts, and previews.
- [ ] Reuse attachment rendering for the panel and supply matching workspace session context when chat links omit it.
- [ ] Run the plugin’s typecheck and tests.

### Query DeepWiki and view insights

- [ ] Test GitHub remote parsing, MCP argument and response handling, and insights for missing, failed, pending, and completed analyses.
- [ ] Add server RPCs and panel views for DeepWiki and Session Insights, including user-initiated generation and draft/copy actions.
- [ ] Run the plugin’s typecheck and tests.

### Rename and verify the plugin

- [ ] Rename the display and package names to Devin, update the README, and preserve existing host settings.
- [ ] Install the exact revision in Paseo. Verify the three features and the existing attachment renderer using fixture responses. Report which live checks were possible.
- [ ] Push the finished branch.
