import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function ensureRunDir(dir) {
  mkdirSync(dir, { recursive: true });
}

export function appendEvent(dir, event) {
  ensureRunDir(dir);
  appendFileSync(join(dir, "night-shift.log"), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, "utf8");
}

export function writeState(dir, state) {
  ensureRunDir(dir);
  const target = join(dir, "state.json");
  const temp = `${target}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temp, target);
}

export function readState(dir) {
  const path = join(dir, "state.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

export function checkpointSaver(dir) {
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    ensureRunDir(dir);
    const target = join(dir, "checkpoint.json");
    const temp = `${target}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }, null, 2)}\n`, "utf8");
    renameSync(temp, target);
    appendEvent(dir, { kind: "checkpoint", phase: event.checkpoint.phase, superstep: event.checkpoint.superstep, next: event.checkpoint.nextNodeIds });
  };
}

export function readCheckpoint(dir) {
  const path = join(dir, "checkpoint.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}
