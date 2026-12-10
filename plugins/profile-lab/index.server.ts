import type { PluginServerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { EvaluationService } from "./server/service.ts";

export default function contribute(server: PluginServerContext) {
  const root = process.env.PROFILE_LAB_HOME ?? join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "profile-lab");
  const service = new EvaluationService(server, root);
  service.start();
  return () => service.stop();
}
