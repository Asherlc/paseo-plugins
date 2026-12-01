# Devin for Paseo

Open **Devin** beside your workspace’s PR and chats. Review Devin’s recordings and private previews, ask DeepWiki about the repo, or use Session Insights to refine a prompt. Existing Devin attachment links render in completed assistant replies on Paseo Desktop and web.

## Setup

1. Use Paseo 0.18.2 or newer, with Node.js and npm on the daemon host. From a checkout of this repository, run the following commands on that host.

   ```sh
   cd plugins/devin-attachments
   npm ci
   paseo plugin install "$PWD"
   ```

   For a Git installation, use `paseo plugin install git:Asherlc/paseo-plugins:plugins/devin-attachments` with `--ref` set to the branch or commit that contains the plugin if needed.

2. In Paseo, open **Settings → Plugins**, select the host, and open the settings gear for **Devin**. Fill in the connection fields and select **Save**.

   - **Devin API token** accepts a Devin v3 service-user key or personal access token with the organization’s `ViewOrgSessions` permission. To replace it, enter the new token and save. To remove it, select **Clear**, then **Save**. [Devin authentication](https://docs.devin.ai/api-reference/authentication) · [Download permissions](https://docs.devin.ai/api-reference/v3/attachments/get-organizations-attachments.md)
   - **Attachment hostname** is your Devin web hostname. The default is `amplitude.devinenterprise.com`.
   - **Default organization ID** supplies the organization for standalone HTTPS links. A `devin:///attachments_private/<org_id>/<uuid>` link supplies its own organization ID.
   - **Default session ID** supplies the source session’s `devin-…` ID for attachment lookups when the link’s organization matches the default organization. Filename or session context in the reply takes precedence, followed by a linked session from the same organization.

Paseo saves these settings in host-side JSON and shares them with clients authorized to manage the daemon. The token entry is masked. Changes take effect when you save. If you used an environment variable in an earlier version, enter the token once in this screen.

## Workspace panel

Use **Open Devin** in the Command Center. In **Review**, enter the Devin session link or ID and its organization ID, then save. The link belongs to this Paseo workspace and supplies a filename-lookup session for matching bare `devin://` links in its chat.

- **Review** shows PRs, recordings, files, and preview links shared in the linked session. The **Session settings** form accepts a private preview URL copied from Devin if the chat messages omit it. Private previews use your Devin browser sign-in. Desktop opens previews in its workspace browser.
- **DeepWiki** starts with the workspace’s GitHub origin. You can edit the repository, ask a question, then copy or add the answer to an existing conversation’s draft. Choose **Devin** for authorized private repos and **Public DeepWiki** for a public repo. An account with an enterprise key or personal token uses the linked or default organization ID for authenticated queries. [Devin MCP](https://docs.devin.ai/work-with-devin/devin-mcp) · [DeepWiki MCP](https://docs.devin.ai/work-with-devin/deepwiki-mcp)
- **Session Insights** shows detected issues and a suggested prompt from a completed session. **Generate insights** requires the Devin token’s `ManageOrgSessions` permission. **Copy** and **Add to draft** let you reuse the prompt. [Session Insights](https://docs.devin.ai/product-guides/session-insights)

## Chat attachments

Images, including WebP files, appear inline. MP4s have playback controls. Other files get a download link. Failed requests show the original URL and a short reason.

## Resolution order

1. GET `https://<host>/attachments/<uuid>`.
2. Use the filename from a matching `https://<host>/attachments/<uuid>/<filename>` link in the reply if present. Otherwise, list the source session’s attachments with Devin v3 and match the UUID. GET the named web URL. Both web requests are anonymous. Devin documents that the web URL requires a browser sign-in. [List session attachments](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session-attachments) · [Devin download workflow](https://docs.devin.ai/api-reference/common-flows#downloading-session-attachments)
3. If the web routes fail, call `GET https://api.devin.ai/v3/organizations/<org_id>/attachments/<attachment_id>/<filename>` with the token. Follow the HTTPS redirect to retrieve the bytes. The daemon removes the token before following redirects. [Devin v3 download endpoint](https://docs.devin.ai/api-reference/v3/attachments/get-organizations-attachments.md)

The daemon caches successful results in memory by organization and UUID. Files may be up to 64 MiB. The daemon gets the files on behalf of connected Paseo clients, so configure the plugin on a host where viewers of the chat may access the attachments.

Paseo exposes a timeline transformer for completed assistant replies. Standalone attachment links become previews in place. Links embedded in prose or lists stay in their Markdown block with the preview below. The runtime ID remains `attachments-devin`, which loads ahead of Better Paseo on Paseo 0.18.2 and retains saved settings through updates. If another plugin claims the same reply first, Paseo uses that plugin’s renderer. Mobile and user messages use Paseo’s standard chat presentation. Standalone HTTPS recognition covers `app.devin.ai` and `*.devinenterprise.com`.

## Verification

Set up the package with `npm ci`, then run `npm run typecheck` and `npm test`.

In testing with a private attachment, the bare web URL returned HTTP 404, the named web URL returned HTTP 401, and the named v3 endpoint returned HTTP 403 without a token. Paseo Desktop showed both original links with “auth required.” Automated tests exercised both link formats and resolved bytes through a simulated authenticated v3 redirect. An authenticated live download requires a token with access to the source organization.
