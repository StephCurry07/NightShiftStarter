# Greenlight Night Crew: Project Plan

## 1. Project goal

Greenlight Night Crew is an overnight repository maintenance system. It reads real SonarQube findings, selects one low-risk issue, asks Tirion to prepare a focused fix, runs the repository checks, and verifies the SonarQube quality gate. It saves each completed stage so a restart continues the same run. It never merges code: it leaves a report and a reviewable patch or pull request for a human.

**One-line pitch:** Omega keeps the night shift moving; Tirion makes the code change; SonarQube is the release gate.

## 2. Why this project fits Night Shift

- **Tirion and SonarQube:** Tirion is the only code-writing worker. Each proposed change is tied to a visible SonarQube issue, and the quality gate is checked after the fix.
- **Omega:** Omega owns the long-running workflow, specialist handoffs, logs, retry boundaries and durable resume behavior.
- **Tool integration:** Omega supplies a finding and constrained task to Tirion, then uses test and quality-gate evidence to decide whether the result may be handed to a reviewer.
- **Real-world value:** Teams routinely accumulate code-quality findings and need safe, auditable cleanup.
- **Demo clarity:** A judge can see the finding, the handoff, the fix, the checks, a forced restart and the morning report.

## 3. Target user and chore

A maintainer of a public GitHub repository who wants small, safe SonarQube issues handled without watching the process overnight.

The chore is deliberately narrow: address one eligible issue per cycle. The first release is not a general autonomous refactoring bot.

## 4. End-to-end workflow

1. **Load configuration.** Validate the repository path, SonarQube project, branch, allowed issue types, risk limits, command allowlist and run budget.
2. **Inspect repository state.** Confirm the checkout is clean, the expected branch is checked out, and required tools/configuration are available. Refuse to modify an unknown or dirty checkout.
3. **Scout findings.** Query SonarQube for open issues and quality-gate status. Normalize the response and retain the issue key, rule, severity, file, line, message and link.
4. **Select a safe issue.** Initially allow only low-risk code smells or clearly bounded bugs. Skip security hotspots, vulnerabilities, secrets, generated files, dependency upgrades, broad refactors and issues without a precise location. Record why findings were skipped.
5. **Prepare the task.** Build a small, explicit task for Tirion with the selected issue and repository guardrails. Save the task before launching the coding worker.
6. **Delegate to Tirion.** Invoke Tirion in noninteractive mode, scoped to the configured repository. Tirion may edit files but must not commit, push, merge, alter credentials or run commands outside the allowlist.
7. **Review the diff.** Check changed paths, diff size and forbidden files. Reject the patch if it exceeds configured bounds or touches protected files.
8. **Verify locally.** Run configured formatting, lint and test commands. If any fail, record the output and stop that candidate; do not claim it is fixed.
9. **Verify with SonarQube.** Trigger or wait for analysis of the candidate branch, retrieve the quality gate and issue state, and require a passing gate plus resolution of the targeted issue before promotion.
10. **Prepare human handoff.** Save a patch and evidence bundle. Optionally create a draft pull request only after all checks pass. Never merge automatically.
11. **Write the morning report.** Summarize what was attempted, changed, checked, skipped or blocked, include evidence links and identify any action needed from the maintainer.
12. **Continue or sleep.** Start the next bounded cycle if the run budget allows; otherwise wait until the next scheduled window.

## 5. Agent roles

Keep the roles distinct and make their outputs structured so the run is auditable.

- **Scout:** Reads repository status and SonarQube results; returns normalized candidates and evidence. It cannot edit files.
- **Triage:** Applies the deterministic safety policy and selects at most one candidate. It cannot edit files or weaken policy.
- **Fixer (Tirion):** Receives exactly one approved task and makes a focused patch. It cannot decide that its own work passed.
- **Verifier:** Runs the configured commands, inspects the diff and obtains SonarQube results. It cannot edit the patch.
- **Reporter:** Produces the morning report from saved workflow results. It cannot invent successful checks or change code.
- **Omega coordinator:** Owns workflow ordering, checkpoints, retries, budgets, cancellation and recovery.

Prefer deterministic code for selection, path checks, command execution and pass/fail gates. Use model judgment only for bounded issue triage and patch creation.

## 6. Safety and trust rules

- No automatic merge, push to the protected branch, or deployment.
- Require a clean worktree before starting; use a dedicated run branch or temporary worktree.
- Allowlist commands; never execute commands copied from Sonar messages or model output.
- Keep tokens in environment variables or a secret store; never write them to logs or reports.
- Restrict edits to configured source paths; reject secrets, CI, lockfile and generated-file changes in the MVP.
- Enforce a maximum diff size, issue count, model call budget, wall-clock duration and retry count.
- Treat Tirion output as untrusted until local checks and SonarQube pass.
- If SonarQube is unavailable, status is unknown, the quality gate fails, or evidence is stale, do not promote the patch.
- Make every decision explainable in the run log, including skipped candidates and failures.

## 7. Durable state and restart design

Persist one run record with a stable run ID and workflow version. Each stage stores its input fingerprint, status, timestamps, output reference and attempt count. Store large logs/diffs as separate artifacts referenced by the checkpoint.

Expected states: `created -> inspected -> findings_loaded -> candidate_selected -> fix_requested -> patch_ready -> local_checks_passed -> sonar_passed -> handoff_ready -> reported`.

On restart:

- Resume from the last completed durable stage.
- Do not repeat read-only completed stages unless their inputs have changed or their evidence is stale.
- Give side-effecting operations idempotency keys based on run ID and stage.
- Before rerunning Tirion, compare repository/diff fingerprints and the saved task state; avoid duplicate edits.
- If the process died during an external operation with uncertain completion, reconcile actual Git/Sonar/GitHub state before retrying.
- Write checkpoints atomically and append timestamped JSONL events to `runs/`.

The pull-the-plug demo should stop the process after a durable stage, restart it, and show the next stage continuing without repeating earlier completed work.

## 8. MVP scope

### Include

- TypeScript/Node application using the official `@future-agi/omega-*` packages.
- One configured repository and one SonarQube project.
- SonarQube issue and quality-gate integration.
- One eligible issue per cycle.
- Tirion CLI handoff for the code change.
- Configured local verification commands.
- Durable Omega workflow with disk-backed checkpoints and resumable run logs.
- Human-readable Markdown morning report and machine-readable JSONL log.
- Dry-run mode and a deterministic fixture mode for rehearsing the full flow.
- Optional GitHub draft PR after verification, behind an explicit configuration flag.

### Defer

- Multiple repositories, parallel fixes, dependency upgrades, security remediation, auto-merge, automatic rebasing, dashboard, Slack notifications and arbitrary shell access.

## 9. Configuration contract

Provide `.env.example` and a checked-in example config with placeholders only. Expected settings include:

- `SONARQUBE_URL`, `SONARQUBE_TOKEN`, `SONARQUBE_PROJECT_KEY`
- `REPOSITORY_PATH`, `BASE_BRANCH`, `WORK_BRANCH_PREFIX`
- `TIRION_COMMAND` and model/provider configuration required by Tirion
- `VERIFY_COMMANDS` from a config file, not from model output
- `MAX_CYCLES`, `MAX_DIFF_FILES`, `MAX_DIFF_LINES`, `RUN_BUDGET_MINUTES`
- `ENABLE_DRAFT_PR` and GitHub credentials if draft PR creation is enabled

Validate configuration at startup and redact secrets from errors and logs.

## 10. Demo repository and evidence

Use a small public sample repository that the team is allowed to modify. Seed or select a real SonarQube finding that is easy to explain and safe to fix. Keep the project itself substantial enough for a meaningful SonarQube scan and a passing quality gate.

Capture evidence for:

- Tirion being used to build the project and being invoked as the fixer.
- Omega agent roles and handoffs.
- The original SonarQube finding and post-fix analysis.
- The passing quality gate and local checks.
- A six-hour unattended run with timestamped logs.
- A pull-the-plug restart with no completed stage repeated.
- A useful, honest morning report that includes failures or skipped work.

## 11. Build sequence

1. Confirm platform prerequisites: Node.js 22.18+, Tirion installed and authenticated, Omega model configured, SonarQube Cloud project available, and a safe demo repository selected.
2. Use Tirion to scaffold the TypeScript application and add the Omega durable workflow, configuration validation and structured run logging.
3. Implement SonarQube read-only issue and gate clients; demonstrate candidate selection in fixture mode.
4. Add guarded Tirion invocation and diff/path policy; first run against a disposable local copy.
5. Add local verification and SonarQube re-analysis; promote only when the quality gate passes.
6. Add optional draft PR handoff and morning report.
7. Exercise crashes at each checkpoint, verify resume behavior, and refine policies based on observed failures.
8. Connect the public GitHub repo to SonarQube Cloud and resolve any project quality findings.
9. Run unattended for at least six hours during the event and retain the complete run log.
10. Record a concise demo (3 minutes maximum) showing the workflow, integration evidence and restart test.

## 12. Definition of done

- A new user can configure the app from the README without undocumented secrets or steps.
- Omega runs the workflow and resumes from durable checkpoints after process termination.
- Omega findings are sourced from SonarQube, and every attempted code edit is delegated to Tirion.
- No patch becomes handoff-ready unless local checks pass and SonarQube reports a passing quality gate with the target issue resolved.
- No code is merged automatically.
- Logs and the morning report distinguish passed, failed, skipped and unknown outcomes accurately.
- The six-hour run log, SonarQube quality-gate link, pull-the-plug recording, public repository and short demo are ready for submission.

## 13. Known setup constraints

At planning time this workspace has Omega packages at version 1.5.0 installed, but Node.js is v22.15.0; Omega requires v22.18.0 or later. Tirion is not currently available as a shell command. Upgrade Node and install/configure Tirion before attempting a live run. The project must be built with Tirion and must use both Tirion and Omega to qualify for prizes.
