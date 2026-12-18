import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, agentStep, createProviderFromModel, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { runCommand, inspectDiff, inspectRepository } from "./repository.mjs";
import { appendEvent, checkpointSaver, readState, writeState } from "./persistence.mjs";
import { loadIssues, qualityGate, waitForAnalysis } from "./sonar.mjs";

const severityRank = { BLOCKER: 0, CRITICAL: 1, MAJOR: 2, MINOR: 3, INFO: 4 };
const severityLimit = { BLOCKER: 0, CRITICAL: 1, MAJOR: 2, MINOR: 3, INFO: 4 };
const readData = (config, dir) => readState(dir) ?? { runId: dir.split(/[\\/]/u).at(-1), status: "running", startedAt: new Date().toISOString(), stages: {} };
const saveStage = (config, dir, key, value) => {
  const data = readData(config, dir);
  data.stages[key] = { completedAt: new Date().toISOString(), value };
  writeState(dir, data);
  appendEvent(dir, { kind: "stage.completed", stage: key, summary: summarize(value) });
  return value;
};
const summarize = (value) => typeof value === "string" ? value.slice(0, 180) : value?.status ?? value?.key ?? "completed";

function stepTool(name, description, execute) {
  return tool({ name, description, execute: async () => execute() });
}

export function createNightShift(config, runDir) {
  mkdirSync(runDir, { recursive: true });
  const inspect = stepTool("inspect_repository", "Confirm the configured worktree is clean and on a dedicated Greenlight branch.", async () => {
    const prior = readData(config, runDir).stages.inspect_repository?.value;
    if (prior) return prior;
    return saveStage(config, runDir, "inspect_repository", inspectRepository(config));
  });
  const scout = stepTool("scout_sonar_findings", "Read open SonarQube issues and the current quality gate.", async () => {
    const prior = readData(config, runDir).stages.scout_sonar_findings?.value;
    if (prior) return prior;
    const [issues, beforeGate] = await Promise.all([loadIssues(config), qualityGate(config)]);
    return saveStage(config, runDir, "scout_sonar_findings", { issues, beforeGate });
  });
  const triage = stepTool("triage_candidate", "Select one bounded, low-risk SonarQube issue using the configured deterministic policy.", async () => {
    const prior = readData(config, runDir).stages.triage_candidate?.value;
    if (prior) return prior;
    const candidates = readData(config, runDir).stages.scout_sonar_findings?.value?.issues ?? [];
    const maxSeverity = severityLimit[config.minimumSeverity ?? "MINOR"] ?? severityLimit.MINOR;
    const eligible = candidates.filter((issue) => {
      const safeType = ["CODE_SMELL", "BUG"].includes(issue.type);
      const severity = severityRank[issue.severity];
      return safeType && severity !== undefined && severity <= maxSeverity && issue.line && issue.component.includes(config.sonarProjectKey);
    }).sort((a, b) => (severityRank[a.severity] - severityRank[b.severity]) || a.key.localeCompare(b.key));
    const choice = eligible[0] ?? null;
    const skipped = candidates.filter((issue) => issue.key !== choice?.key).map((issue) => ({ key: issue.key, reason: !issue.line ? "no precise source line" : !["CODE_SMELL", "BUG"].includes(issue.type) ? "issue type is outside MVP policy" : "lower priority or outside severity policy" }));
    return saveStage(config, runDir, "triage_candidate", { choice, skipped });
  });
  const delegate = stepTool("delegate_to_tirion", "Ask Tirion to prepare one focused code change for the approved finding.", async () => {
    const state = readData(config, runDir);
    const candidate = state.stages.triage_candidate?.value?.choice;
    if (!candidate) return saveStage(config, runDir, "delegate_to_tirion", { status: "no_candidate" });
    const review = state.stages.risk_review?.value;
    const reviewText = typeof review === "string" ? review : review?.content ?? JSON.stringify(review ?? "");
    if (!/^\s*APPROVE(?:\b|:)/iu.test(reviewText) || /^\s*REJECT\b/iu.test(reviewText)) {
      return saveStage(config, runDir, "delegate_to_tirion", { status: "rejected_by_risk_review", reason: reviewText.slice(0, 500) || "Omega risk review did not approve the candidate." });
    }
    const previous = state.stages.delegate_to_tirion?.value;
    if (previous?.status === "patch_ready") return previous;
    if (previous?.status === "started") {
      try {
        const diff = inspectDiff(config);
        writeFileSync(join(runDir, "change.patch"), diff.patch, "utf8");
        return saveStage(config, runDir, "delegate_to_tirion", { status: "patch_ready", reconciledAfterRestart: true, files: diff.files, changedLines: diff.changedLines, patch: diff.patch });
      } catch {
        throw new Error("Tirion was interrupted with an uncertain outcome. No diff is present; refusing to launch it a second time automatically. Reconcile the worktree, then start a new run.");
      }
    }
    const prompt = [
      "Fix exactly the one SonarQube issue below in this repository.",
      "Only edit files under the configured allowed source roots. Keep the diff focused.",
      "Do not commit, push, merge, change configuration or dependencies, edit secrets, or run commands.",
      "Do not claim checks passed; the external workflow will run them.",
      "If a safe focused fix is not clear, make no edits and explain why.",
      `Issue key: ${candidate.key}`,
      `Type/severity: ${candidate.type}/${candidate.severity}`,
      `Rule: ${candidate.rule}`,
      `File component: ${candidate.component}`,
      `Line: ${candidate.line}`,
      `Finding: ${candidate.message}`,
      `SonarQube evidence: ${candidate.url}`
    ].join("\n");
    state.stages.delegate_to_tirion = { status: "started", startedAt: new Date().toISOString(), issueKey: candidate.key };
    writeState(runDir, state);
    appendEvent(runDir, { kind: "tirion.started", issueKey: candidate.key });
    const result = runCommand(config.tirionCommand ?? "tirion", ["--prompt", prompt], config.repositoryPath, 30 * 60 * 1000);
    if (result.status !== 0) throw new Error(`Tirion exited with status ${result.status ?? result.signal}.`);
    let diff;
    try { diff = inspectDiff(config); } catch (error) {
      return saveStage(config, runDir, "delegate_to_tirion", { status: "no_patch", explanation: error.message, output: result.stdout.slice(-6000) });
    }
    writeFileSync(join(runDir, "change.patch"), diff.patch, "utf8");
    return saveStage(config, runDir, "delegate_to_tirion", { status: "patch_ready", files: diff.files, changedLines: diff.changedLines, patch: diff.patch, output: result.stdout.slice(-6000) });
  });
  const verify = stepTool("verify_patch", "Run only the fixed repository verification commands from configuration.", async () => {
    const prior = readData(config, runDir).stages.verify_patch?.value;
    if (prior?.status === "passed") return prior;
    const fix = readData(config, runDir).stages.delegate_to_tirion?.value;
    if (fix?.status !== "patch_ready") return saveStage(config, runDir, "verify_patch", { status: "blocked", reason: fix?.status ?? "no patch" });
    const results = [];
    for (const item of config.verifyCommands) {
      if (!item || typeof item.command !== "string" || !Array.isArray(item.args) || item.args.some((arg) => typeof arg !== "string")) throw new Error("Each verifyCommands item must contain a command and a string args array.");
      const result = runCommand(item.command, item.args, config.repositoryPath, 20 * 60 * 1000);
      results.push({ command: item.command, args: item.args, status: result.status, stdout: result.stdout.slice(-8000), stderr: result.stderr.slice(-8000) });
      if (result.status !== 0) return saveStage(config, runDir, "verify_patch", { status: "failed", results });
    }
    if (!config.analysisCommand || typeof config.analysisCommand.command !== "string" || !Array.isArray(config.analysisCommand.args)) {
      return saveStage(config, runDir, "verify_patch", { status: "blocked", reason: "analysisCommand is not configured; SonarQube results cannot be proven fresh for this branch.", results });
    }
    const branch = readData(config, runDir).stages.inspect_repository.value.branch;
    const args = config.analysisCommand.args.map((arg) => arg.replaceAll("{branch}", branch).replaceAll("{projectKey}", config.sonarProjectKey));
    const analysisStartedAt = Date.now();
    const analysis = runCommand(config.analysisCommand.command, args, config.repositoryPath, 30 * 60 * 1000, { SONAR_TOKEN: config.sonarToken, SONAR_HOST_URL: config.sonarUrl });
    results.push({ command: config.analysisCommand.command, args, status: analysis.status, stdout: analysis.stdout.slice(-8000), stderr: analysis.stderr.slice(-8000) });
    if (analysis.status !== 0) return saveStage(config, runDir, "verify_patch", { status: "failed", results });
    const taskFile = join(config.repositoryPath, config.sonarReportTaskPath ?? ".scannerwork/report-task.txt");
    if (!existsSync(taskFile) || statSync(taskFile).mtimeMs < analysisStartedAt) {
      return saveStage(config, runDir, "verify_patch", { status: "blocked", reason: "Sonar scanner did not write a fresh report-task file.", results });
    }
    const taskMatch = readFileSync(taskFile, "utf8").match(/^ceTaskId=(.+)$/mu);
    if (!taskMatch) return saveStage(config, runDir, "verify_patch", { status: "blocked", reason: "Sonar report-task file has no compute-engine task ID.", results });
    const completedAnalysis = await waitForAnalysis(config, taskMatch[1]);
    return saveStage(config, runDir, "verify_patch", { status: "passed", results, ...completedAnalysis });
  });
  const gate = stepTool("check_sonar_gate", "Confirm fresh branch analysis passes and the selected issue is resolved.", async () => {
    const prior = readData(config, runDir).stages.check_sonar_gate?.value;
    if (prior?.status === "passed") return prior;
    const state = readData(config, runDir);
    const verifyResult = state.stages.verify_patch?.value;
    if (verifyResult?.status !== "passed") return saveStage(config, runDir, "check_sonar_gate", { status: "blocked", reason: "Local verification or fresh Sonar analysis did not pass." });
    const branch = state.stages.inspect_repository.value.branch;
    const [gateResult, issues] = await Promise.all([qualityGate(config, branch, verifyResult.analysisId), loadIssues(config, branch)]);
    const issueKey = state.stages.triage_candidate.value.choice.key;
    const unresolved = issues.some((issue) => issue.key === issueKey);
    const status = gateResult.status === "OK" && !unresolved ? "passed" : "failed";
    return saveStage(config, runDir, "check_sonar_gate", { status, gate: gateResult, targetIssueResolved: !unresolved, checkedAt: new Date().toISOString() });
  });
  const report = stepTool("write_morning_report", "Write an honest morning handoff with actions, evidence and failures.", async () => {
    const state = readData(config, runDir);
    const prior = state.stages.write_morning_report?.value;
    if (prior) return prior;
    const candidate = state.stages.triage_candidate?.value?.choice;
    const fix = state.stages.delegate_to_tirion?.value;
    const verification = state.stages.verify_patch?.value;
    const quality = state.stages.check_sonar_gate?.value;
    const result = !candidate ? "No eligible SonarQube issue was found." : quality?.status === "passed" ? "Verified patch is ready for human review." : "No patch was promoted; review the recorded blocker or failure.";
    const lines = ["# Greenlight Night Crew: Morning Report", "", `Run: ${state.runId}`, `Started: ${state.startedAt}`, `Finished: ${new Date().toISOString()}`, "", `## Result\n${result}`, "", `## Selected issue\n${candidate ? `- ${candidate.key} — ${candidate.type}/${candidate.severity}: ${candidate.message}\n- ${candidate.url}` : "- None"}`, "", `## Tirion\n- Status: ${fix?.status ?? "not run"}`, `- Changed files: ${(fix?.files ?? []).join(", ") || "none"}`, `- Patch: ${fix?.status === "patch_ready" ? "[change.patch](change.patch)" : "not produced"}`, "", `## Local verification\n- Status: ${verification?.status ?? "not run"}`, ...(verification?.results ?? []).map((item) => `- ${item.command} ${item.args.join(" ")}: ${item.status === 0 ? "passed" : "failed"}`), "", `## SonarQube gate\n- Status: ${quality?.status ?? "not checked"}`, `- Quality gate: ${quality?.gate?.status ?? "unknown"}`, `- Target issue resolved: ${quality?.targetIssueResolved === true ? "yes" : "no/unknown"}`, "", `## Needs attention\n${quality?.status === "passed" ? "- Human review and approval are required before merge." : `- Inspect runs/${state.runId}/night-shift.log and resolve the recorded blocker.`}`, ""];
    writeFileSync(join(runDir, "morning-report.md"), lines.join("\n"), "utf8");
    return saveStage(config, runDir, "write_morning_report", { path: join(runDir, "morning-report.md"), status: quality?.status ?? "blocked" });
  });

  const definitions = [inspect, scout, triage, delegate, verify, gate, report];
  const registry = new ToolRegistry({ validateInput: true });
  for (const definition of definitions) registry.register(definition);
  const model = createProviderFromModel(config.omegaModel);
  const riskReviewer = {
    id: "risk-reviewer",
    name: "Risk Reviewer",
    instructions: "Review one candidate SonarQube finding for safe, focused remediation. Return exactly APPROVE or REJECT first, then one short reason. Approve only a low-risk, localized code smell or clearly bounded bug. Reject security findings, ambiguous changes, missing source locations, and no-candidate input. This is advisory; deterministic policy still gates all edits.",
    model: model.id,
    tools: []
  };
  const onEvent = async (event) => {
    if (event.kind === "workflow.step.finished" && event.nodeId === "risk_review" && event.step?.output !== undefined) {
      const state = readData(config, runDir);
      state.stages.risk_review = { completedAt: event.timestamp, value: event.step.output };
      writeState(runDir, state);
      appendEvent(runDir, { kind: "agent.completed", agent: "Risk Reviewer" });
    }
    checkpointSaver(runDir)(event);
  };
  const workflow = defineWorkflow({
    id: "greenlight-night-crew",
    name: "Greenlight Night Crew",
    description: "Scout safe SonarQube findings, delegate a fix to Tirion, verify it and prepare a human handoff.",
    version: "0.1.0",
    steps: [
      inputStep(),
      toolStep(inspect.name, inspect),
      toolStep(scout.name, scout),
      toolStep(triage.name, triage),
      agentStep("risk_review", riskReviewer, { input: "Review this candidate payload and decide if it is safe to delegate: {{nodes.triage_candidate.content}}" }),
      toolStep(delegate.name, delegate),
      toolStep(verify.name, verify),
      toolStep(gate.name, gate),
      toolStep(report.name, report),
      outputStep("handoff")
    ]
  });
  const providers = new ProviderRegistry().register(model);
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: registry, providers }), agents: [riskReviewer], onEvent, maxSupersteps: 16 });
  return { workflow, runner };
}

export async function executeNightShift(config, runDir, { resume = false } = {}) {
  const { workflow, runner } = createNightShift(config, runDir);
  const input = { runId: runDir.split(/[\\/]/u).at(-1), startedAt: new Date().toISOString() };
  const checkpointPath = join(runDir, "checkpoint.json");
  if (resume) {
    const saved = JSON.parse((await import("node:fs")).readFileSync(checkpointPath, "utf8"));
    return runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint, runId: saved.workflowRunId });
  }
  return runner.run(workflow, { input });
}
