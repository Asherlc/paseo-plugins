import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentMessage, messageSchema } from "../client/message";

const uuid = "14c480d0-64f3-410d-aa45-938128d70c66";
const orgId = "org-example";
const filename = "preview.webp";
const devin = `devin:///attachments_private/${orgId}/${uuid}`;
const https = `https://amplitude.devinenterprise.com/attachments/${uuid}/${filename}`;

test("pairs the example links by UUID and retains surrounding Markdown", () => {
  const message = attachmentMessage(`# Review\n\n[Screenshot](${devin})\n\n**Original** ${https}\n\nDone.`);
  assert.ok(messageSchema.safeParse(message).success);
  assert.deepEqual(JSON.parse(JSON.stringify(message)), message);
  assert.deepEqual(message, [
    { markdown: "# Review" },
    { href: devin, input: { uuid, orgId, filename } },
    { markdown: `\n\n**Original** ${https}` },
    { href: https, input: { uuid, orgId, filename } },
    { markdown: "\n\nDone." },
  ]);
});

test("accepts a standalone named link and recovers a Devin session hint", () => {
  const sessionId = "devin-abc123";
  const session = `https://amplitude.devinenterprise.com/sessions/${sessionId}`;
  const message = attachmentMessage(`[Devin session](${session})\n\n<${https}>`);
  assert.deepEqual(message?.at(-1), { href: https, input: { uuid, filename, sessionId } });
});

test("leaves code, malformed references, and unrelated HTTPS links in the host renderer", () => {
  assert.equal(attachmentMessage(`\`${devin}\`\n\n\`\`\`md\n${https}\n\`\`\``), undefined);
  assert.equal(attachmentMessage(devin + "/unexpected"), undefined);
  assert.equal(attachmentMessage(https.replace("amplitude.devinenterprise.com", "example.com")), undefined);
});
