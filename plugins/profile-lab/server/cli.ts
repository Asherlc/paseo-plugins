import { mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { configSchema } from "./config.ts";
import { runDemo } from "./demo.ts";

const { values } = parseArgs({ options: {
  "dry-run": { type: "boolean" }, home: { type: "string" }, pause: { type: "boolean" }, resume: { type: "boolean" },
  history: { type: "boolean" }, check: { type: "boolean" },
} });
if (values["dry-run"]) {
  const directory = values.home ? resolve(values.home) : await mkdtemp(join(tmpdir(), "profile-lab-demo-"));
  const result = await runDemo(directory);
  await writeFile(join(directory, "report.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ directory, ...result }, null, 2));
} else if (values.home) {
  const root = resolve(values.home);
  if (values.history) {
    const db = new DatabaseSync(join(root, "state", "evaluations.sqlite"), { readOnly: true });
    try {
      const recent = db.prepare("SELECT json_extract(event.value, '$.at') AS at, json_extract(event.value, '$.action') AS action, json_extract(event.value, '$.reason') AS reason, json_extract(event.value, '$.roundId') AS roundId FROM engine, json_each(engine.state, '$.audit') AS event ORDER BY CAST(event.key AS INTEGER) DESC LIMIT 30").all();
      console.log(JSON.stringify({ recent }, null, 2));
    } finally { db.close(); }
  } else {
    const path = join(root, "config.json");
    const prior = await readFile(path, "utf8");
    const configuration = configSchema.parse(JSON.parse(prior));
    if (values.pause && values.resume) throw new Error("Choose pause or resume");
    if (values.pause || values.resume) {
      configuration.policy.paused = !!values.pause;
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(configuration, null, 2) + "\n", { mode: 0o600 });
      if (await readFile(path, "utf8") !== prior) throw new Error("Configuration changed concurrently");
      await rename(temporary, path);
    }
    console.log(JSON.stringify({ valid: true, mode: configuration.policy.mode, paused: configuration.policy.paused, roles: configuration.policy.roles.map(role => role.id) }));
  }
} else {
  throw new Error("Use --dry-run, or --home <profile-lab directory> with --check, --pause, --resume or --history");
}
