import { mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { configSchema, isOperatorPaused, operatorPausePath } from "./config.ts";
import { runDemo } from "./demo.ts";
import { loadPublishedReviewEvidence } from "./published.ts";

function modelSelection(selection: string | undefined) {
  const separator = selection?.indexOf("/") ?? -1;
  if (!selection || separator < 1 || separator === selection.length - 1) throw new Error("Use the full Paseo provider/model selection for --incumbent and --challenger");
  return { provider: selection.slice(0, separator), model: selection.slice(separator + 1) };
}

const { values } = parseArgs({ options: {
  "dry-run": { type: "boolean" }, home: { type: "string" }, pause: { type: "boolean" }, resume: { type: "boolean" },
  history: { type: "boolean" }, check: { type: "boolean" },
  published: { type: "boolean" }, incumbent: { type: "string" }, challenger: { type: "string" },
} });
const selectedModes = [values["dry-run"], values.pause, values.resume, values.history, values.check, values.published].filter(Boolean);
if (selectedModes.length > 1) throw new Error("Choose one of --dry-run, --check, --pause, --resume, --history or --published");
if (values["dry-run"]) {
  const directory = values.home ? resolve(values.home) : await mkdtemp(join(tmpdir(), "profile-lab-demo-"));
  const result = await runDemo(directory);
  await writeFile(join(directory, "report.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ directory, ...result }, null, 2));
} else if (values.home) {
  const root = resolve(values.home);
  if (values.published) {
    const incumbent = modelSelection(values.incumbent);
    const challenger = modelSelection(values.challenger);
    const configuration = configSchema.parse(JSON.parse(await readFile(join(root, "config.json"), "utf8")));
    const evidence = await loadPublishedReviewEvidence(configuration.publishedScores, {
      cacheDirectory: join(root, "state", "published"), baseDirectory: root,
    });
    console.log(JSON.stringify({ incumbent, challenger, ...evidence.compare(incumbent, challenger), diagnostics: evidence.diagnostics }, null, 2));
  } else if (values.history) {
    const db = new DatabaseSync(join(root, "state", "evaluations.sqlite"), { readOnly: true });
    try {
      const recent = db.prepare("SELECT json_extract(event.value, '$.at') AS at, json_extract(event.value, '$.action') AS action, json_extract(event.value, '$.reason') AS reason, json_extract(event.value, '$.roundId') AS roundId FROM engine, json_each(engine.state, '$.audit') AS event ORDER BY CAST(event.key AS INTEGER) DESC LIMIT 30").all();
      console.log(JSON.stringify({ recent }, null, 2));
    } finally { db.close(); }
  } else {
    const configuration = configSchema.parse(JSON.parse(await readFile(join(root, "config.json"), "utf8")));
    const pausePath = operatorPausePath(root);
    if (values.pause) {
      await mkdir(dirname(pausePath), { recursive: true, mode: 0o700 });
      await writeFile(pausePath, Buffer.alloc(0), { flag: "wx", mode: 0o600 }).catch(error => {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      });
    }
    if (values.resume) {
      await unlink(pausePath).catch(error => {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      });
    }
    const paused = configuration.policy.paused || await isOperatorPaused(root);
    console.log(JSON.stringify({ valid: true, mode: configuration.policy.mode, paused, roles: configuration.policy.roles.map(role => role.id) }));
  }
} else {
  throw new Error("Use --dry-run, or --home <profile-lab directory> with --check, --pause, --resume, --history or --published");
}
