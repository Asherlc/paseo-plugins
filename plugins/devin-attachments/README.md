# Devin attachments for Paseo

Preview Devin attachment links in completed assistant replies on Paseo Desktop and web. Images, including WebP files, appear inline. MP4s have playback controls. Other files get a download link. If a request fails, the reply shows the original URL and a short reason.

## Setup

1. Use Paseo 0.18.2 or newer, with Node.js and npm on the daemon host. From a checkout of this repository, run the following commands on that host.

   ```sh
   cd plugins/devin-attachments
   npm ci
   paseo plugin install "$PWD"
   ```

   For a Git installation, use `paseo plugin install git:Asherlc/paseo-plugins:plugins/devin-attachments` with `--ref` set to the branch or commit that contains the plugin if needed.

2. Set `DEVIN_API_KEY` in the environment used to start the **Paseo daemon**. `DEVIN_API_TOKEN` is also accepted. Use a Devin v3 service-user API key or personal access token with the organization’s `ViewOrgSessions` permission for downloads. A shell opened after the desktop-managed daemon starts has its own environment. Start the service with the variables set in its launch environment. [Devin authentication](https://docs.devin.ai/api-reference/authentication) · [Download permissions](https://docs.devin.ai/api-reference/v3/attachments/get-organizations-attachments.md)

3. Set `DEVIN_ATTACHMENT_HOST` to your Devin web hostname, without a scheme or path. It defaults to `amplitude.devinenterprise.com`. Set `DEVIN_ORG_ID` if you use HTTPS links on their own. A `devin:///attachments_private/<org_id>/<uuid>` link carries its organization ID.

4. For a bare `devin://` link, include a matching Devin HTTPS attachment link or a Devin session link in the same assistant reply. You can also set `DEVIN_SESSION_ID` to the source session’s `devin-…` ID if you primarily preview files from one session. The v3 session attachment list needs that ID, and the v3 download needs the filename.

## Resolution order

1. GET `https://<host>/attachments/<uuid>`.
2. Use the filename from a matching `https://<host>/attachments/<uuid>/<filename>` link in the reply if present. Otherwise, list the source session’s attachments with Devin v3 and match the UUID. GET the named web URL. Both web requests are anonymous. Devin documents that the web URL requires a browser sign-in. [List session attachments](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session-attachments) · [Devin download workflow](https://docs.devin.ai/api-reference/common-flows#downloading-session-attachments)
3. If the web routes fail, call `GET https://api.devin.ai/v3/organizations/<org_id>/attachments/<attachment_id>/<filename>` with the token. Follow the HTTPS redirect to retrieve the bytes. The daemon removes the token before following redirects. [Devin v3 download endpoint](https://docs.devin.ai/api-reference/v3/attachments/get-organizations-attachments.md)

The daemon caches successful results in memory by organization and UUID. Files may be up to 64 MiB. The daemon gets the files on behalf of connected Paseo clients, so configure the plugin on a host where viewers of the chat may access the attachments.

Paseo exposes a timeline transformer for completed assistant replies. Standalone attachment links become previews in place. Links embedded in prose or lists stay in their Markdown block with the preview below. The default runtime ID is `attachments-devin`, which loads ahead of Better Paseo on Paseo 0.18.2. If another plugin claims the same reply first, Paseo uses that plugin’s renderer. Mobile and user messages use Paseo’s standard presentation. Standalone HTTPS recognition covers `app.devin.ai` and `*.devinenterprise.com`.

## Verification

Set up the package with `npm ci`, then run `npm run typecheck` and `npm test`.

In testing with a private attachment, the bare web URL returned HTTP 404, the named web URL returned HTTP 401, and the named v3 endpoint returned HTTP 403 without a token. Paseo Desktop showed both original links with “auth required.” Automated tests exercised both link formats and resolved bytes through a simulated authenticated v3 redirect. An authenticated live download requires a token with access to the source organization.
