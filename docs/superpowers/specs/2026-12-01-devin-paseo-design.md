# Devin for Paseo

Expand the installed Devin attachment plugin into a workspace integration. Someone reviewing a Devin-created change can find its verification recording, open its live preview, ask DeepWiki about the repository, and reuse the prompt suggested by Session Insights.

## Workspace link

The user chose to link one Devin session per Paseo workspace. Register a **Devin** workspace panel and a Command Center entry to open it. Paseo renders the panel as a workspace tab alongside its built-in views.

Accept a Devin session link or a `devin-…` ID and an organization ID. Seed the organization from the plugin’s host settings. Validate both IDs and keep the pair in the workspace’s metadata through Paseo’s SDK. The panel can replace or clear the link. Reopening the workspace restores it. The link persists independently of the default session ID in Settings.

An organization-wide search by PR would require extra API reads and could find several Devin sessions for one PR. A saved user-selected link gives the panel a specific source session. Calls are scoped to that organization and session.

## Review artifacts

- Show the linked session’s title, session link, and pull requests from the v3 session endpoint.
- List Devin-produced attachments from the v3 session attachments endpoint. Show recordings and images through the existing Desktop and web renderer and offer downloads for other files. On mobile, open the authenticated Devin attachment page. Pass the attachment ID, filename, organization, and session from the response into the resolver. Preserve the existing lookup order for links in chat.
- Recognize HTTPS preview links under `preview.devinapps.com` in Devin-authored session messages. Read messages with documented cursor pagination, with a bounded page size and a continuation action when more messages are available. Some preview cards may be absent from the API’s message text. Accept a pasted URL under the same HTTPS preview domain, validate it before saving it with the workspace link, and open it in Paseo’s workspace browser where supported. Other clients use the external browser. Devin’s existing browser sign-in authorizes previews.
- Use an explicit filename or session hint first for chat attachment links. For a bare `devin://` link, use the linked workspace session when its organization matches the link. Otherwise, use the configured default session when its organization matches.

## DeepWiki

Use the current workspace’s GitHub repository from its Git remote. Show the repository beside the question field and allow a GitHub owner/repo override if the remote is missing, uses another forge, or points to a fork. A user-submitted question invokes `ask_wiki_question` with that repository slug. Default to authenticated Devin MCP. Public DeepWiki requires an explicit service selection and a public-visibility check with GitHub before the question is sent. Use the standard MCP client and fixed service endpoints.

Show the answer and preserve source links supplied by the service. After seeing the answer, the user selects an existing conversation in the current workspace through **Add to draft**. Address that conversation by ID, append through Paseo’s composer SDK, and leave sending to the user. Provide a copy action for a new conversation or when a composer is unavailable.

## Session Insights

Show the linked session’s available issues and suggested prompt through the v3 insights endpoint. Display states for missing, pending, failed, and completed analyses. Offer **Generate insights** for eligible completed sessions when an analysis is missing or failed. This explicit action requires `ManageOrgSessions`. Monitor generation while the view is open and give the user a prompt to copy or add to a draft when ready.

## Installation and data access

Rename the display name and documentation to **Devin**. Keep the existing runtime ID `attachments-devin`, Git source folder `plugins/devin-attachments`, and settings document ID `connection` to preserve installed updates, saved credentials, and timeline transformer ordering. Keep configuration in Paseo Settings.

Use the current host-scoped settings and the same Paseo daemon-management permission that gates the existing attachment RPCs. The daemon uses the saved token for the fixed Devin API and authenticated MCP origins. It sends the organization and session IDs used in lookups, and the repository and question when the user asks DeepWiki. The public DeepWiki server receives only the explicitly submitted repository and question. Existing attachment handling removes authorization from download redirects. Render errors without credentials and preserve the existing original-link fallback. API access is subject to the organization’s Devin permissions.

## Acceptance checks

- Updating an existing installation preserves its settings and the existing desktop/web chat attachment behavior.
- A linked workspace reopens with the same session and shows its PR links, at least one fixture recording, and a fixture preview link. Another workspace’s link is independent.
- Public and authenticated DeepWiki fixture replies render links and can be added to a selected draft without sending it.
- A completed fixture session shows a detected issue and suggested prompt. Missing or failed analysis has a clear state and generation starts only from the user action.
- Verify on Paseo’s supported SDK and mock Devin’s HTTP/MCP responses in automated tests. Use a live authorized session for an end-to-end check if credentials are available.

## References

- [Paseo workspace panels, browsers, and composers](https://paseo.sh/docs/plugins/reference.md)
- [Devin session](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session)
- [Devin attachments](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session-attachments)
- [Devin session messages](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session-messages)
- [Devin test recordings](https://docs.devin.ai/work-with-devin/testing-and-recordings)
- [Devin browser previews](https://docs.devin.ai/work-with-devin/browser-previews)
- [Devin MCP](https://docs.devin.ai/work-with-devin/devin-mcp)
- [DeepWiki MCP](https://docs.devin.ai/work-with-devin/deepwiki-mcp)
- [Devin Session Insights](https://docs.devin.ai/product-guides/session-insights)
