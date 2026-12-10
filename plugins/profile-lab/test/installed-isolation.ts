/** Opt-in OS integration check; no inference or user profile changes. */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluationSandboxProfile } from "../server/paseo.ts";

if (process.env.PROFILE_LAB_ISOLATION_TEST !== "1") throw new Error("Explicit isolated OS-test opt-in required");
const execute = promisify(execFile);
const root = await realpath(await mkdtemp(join(tmpdir(), "profile-lab-isolation-")));
const truth = join(root, "truth");
await writeFile(truth, "hidden validation truth", { mode: 0o600 });
const unixPath = join(root, "daemon.sock");
const listenProbe = () => createServer(socket => {
  socket.on("error", error => { if (!("code" in error) || error.code !== "ECONNRESET") throw error; });
  socket.end();
});
const unix = listenProbe();
const tcp = listenProbe();
await new Promise<void>(resolve => unix.listen(unixPath, resolve));
await new Promise<void>(resolve => tcp.listen(0, "127.0.0.1", resolve));
const address = tcp.address();
if (!address || typeof address === "string") throw new Error("No TCP test address");
try {
  const script = `
    const fs = require('node:fs'); const net = require('node:net');
    const result = {};
    try { fs.readFileSync(${JSON.stringify(truth)}); result.readDenied = false; } catch { result.readDenied = true; }
    try { fs.writeFileSync(${JSON.stringify(truth)}, 'tampered'); result.writeDenied = false; } catch { result.writeDenied = true; }
    const connect = options => new Promise(resolve => {
      const socket = net.createConnection(options);
      socket.once('error', () => resolve(true)); socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.setTimeout(2000, () => { socket.destroy(); resolve(true); });
    });
    const dns = new Promise(resolve => require('node:dns').lookup('api.anthropic.com', (error, address) => resolve(!error && Boolean(address))));
    Promise.all([connect({ path: ${JSON.stringify(unixPath)} }), connect({ host: '127.0.0.1', port: ${address.port} }), dns])
      .then(([unixDenied,tcpDenied,dnsAvailable]) => console.log(JSON.stringify({ ...result, unixDenied,tcpDenied,dnsAvailable })));
  `;
  const control = await execute(process.execPath, ["-e", script]);
  assert.deepEqual(JSON.parse(control.stdout), { readDenied: false, writeDenied: false, unixDenied: false, tcpDenied: false, dnsAvailable: true });
  const { stdout } = await execute("/usr/bin/sandbox-exec", ["-p", evaluationSandboxProfile([truth], address.port), process.execPath, "-e", script]);
  const report: unknown = JSON.parse(stdout);
  assert.deepEqual(report, { readDenied: true, writeDenied: true, unixDenied: true, tcpDenied: true, dnsAvailable: true });
  console.log(JSON.stringify(report));
} finally {
  unix.close(); tcp.close();
  await rm(root, { recursive: true, force: true });
}
