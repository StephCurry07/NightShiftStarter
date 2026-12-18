import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "./config.mjs";
import { appendEvent, readState, writeState } from "./persistence.mjs";
import { executeNightShift } from "./workflow.mjs";

function latestRun(dir) {
  if (!existsSync(dir)) return null;
  const candidates = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name)).sort().reverse();
  return candidates.find((path) => {
    if (!existsSync(join(path, "checkpoint.json"))) return false;
    const state = readState(path);
    return !state?.status || state.status === "running";
  }) ?? null;
}

try {
  const config = loadConfig();
  const args = new Set(process.argv.slice(2));
  if (args.has("--check-config")) {
    console.log(`Configuration valid. Repository: ${config.repositoryPath}`);
    process.exit(0);
  }
  let runDir;
  let resume = args.has("--resume");
  if (resume) {
    runDir = latestRun(config.runDir);
    if (!runDir) throw new Error("No saved run checkpoint was found under the configured run directory.");
  } else {
    const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
    runDir = resolve(config.runDir, runId);
    mkdirSync(runDir, { recursive: true });
    appendEvent(runDir, { kind: "run.started", runId });
  }
  console.log(`${resume ? "Resuming" : "Starting"} Greenlight Night Crew in ${runDir}`);
  const result = await executeNightShift(config, runDir, { resume });
  const state = readState(runDir) ?? {};
  state.status = result.status;
  state.endedAt = new Date().toISOString();
  writeState(runDir, state);
  appendEvent(runDir, { kind: "run.finished", status: result.status });
  console.log(`Omega workflow ${result.status}. See ${join(runDir, "morning-report.md")}`);
  if (result.status !== "succeeded") process.exitCode = 1;
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown error";
  console.error(`Greenlight Night Crew stopped: ${message}`);
  process.exitCode = 1;
}
