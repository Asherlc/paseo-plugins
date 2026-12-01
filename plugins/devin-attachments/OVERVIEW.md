# Devin

Review work from Devin in a Paseo workspace. Link a session to see its pull requests, recordings, and private preview URLs. Ask DeepWiki about the workspace repository and add its answer to a conversation draft. Session Insights shows detected issues and a suggested prompt for a completed session.

Open the Devin settings gear and enter a Devin API token with access to the relevant organization. Use a token with `ViewOrgSessions` for downloads and `ManageOrgSessions` to generate insights. The panel works in supported Paseo clients on version 0.18.2 or newer. Desktop and web preview attachments inline, and mobile opens the file’s Devin page. Private live previews use your browser’s Devin sign-in.

Paseo stores the token in host-side settings. The daemon sends session references to Devin’s API and queries either Devin MCP or public DeepWiki when you ask a question. The selected service receives the repository and question. When you select public DeepWiki, the daemon checks repository visibility with GitHub first. Private attachment downloads use the Devin API and its signed download redirect.
