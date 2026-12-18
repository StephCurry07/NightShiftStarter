export async function sonarRequest(config, path) {
  const auth = Buffer.from(`${config.sonarToken}:`).toString("base64");
  const response = await fetch(`${config.sonarUrl}/api/${path}`, { headers: { Authorization: `Basic ${auth}`, Accept: "application/json" } });
  if (!response.ok) throw new Error(`SonarQube request failed (${response.status}) for ${path.split("?")[0]}.`);
  return response.json();
}

export async function loadIssues(config, branch) {
  const params = new URLSearchParams({ componentKeys: config.sonarProjectKey, resolved: "false", ps: "100", types: config.issueTypes.join(",") });
  if (branch && branch !== config.baseBranch) params.set("branch", branch);
  const result = await sonarRequest(config, `issues/search?${params}`);
  return (result.issues ?? []).map((issue) => ({ key: issue.key, rule: issue.rule, type: issue.type, severity: issue.severity, component: issue.component, line: issue.line ?? null, message: issue.message, url: `${config.sonarUrl}/project/issues?id=${encodeURIComponent(config.sonarProjectKey)}&issues=${encodeURIComponent(issue.key)}` }));
}

export async function waitForAnalysis(config, taskId, timeoutMs = 5 * 60 * 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await sonarRequest(config, `ce/task?id=${encodeURIComponent(taskId)}`);
    const task = result.task;
    if (task?.status === "SUCCESS" && task.analysisId) return { analysisId: task.analysisId, completedAt: task.executedAt ?? new Date().toISOString() };
    if (["FAILED", "CANCELED"].includes(task?.status)) throw new Error(`SonarQube analysis ended with status ${task.status}.`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
  }
  throw new Error("Timed out waiting for SonarQube to finish the branch analysis.");
}

export async function qualityGate(config, branch, analysisId) {
  const params = analysisId ? new URLSearchParams({ analysisId }) : new URLSearchParams({ projectKey: config.sonarProjectKey });
  if (!analysisId && branch && branch !== config.baseBranch) params.set("branch", branch);
  const result = await sonarRequest(config, `qualitygates/project_status?${params}`);
  const gate = result.projectStatus;
  if (!gate?.status) throw new Error("SonarQube returned no quality gate status.");
  return { status: gate.status, conditions: (gate.conditions ?? []).map(({ status, metricKey, actualValue, errorThreshold }) => ({ status, metricKey, actualValue, errorThreshold })) };
}
