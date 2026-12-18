import { spawnSync } from "node:child_process";
import { realpathSync, existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export function runCommand(command, args, cwd, timeout = 20 * 60 * 1000, extraEnv = {}) {
  const windows = process.platform === "win32";
  const powershell = "$command = $env:GREENLIGHT_COMMAND; $commandArgs = @($env:GREENLIGHT_ARGS_JSON | ConvertFrom-Json); & $command @commandArgs; exit $LASTEXITCODE";
  const result = windows
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", powershell], {
        cwd, encoding: "utf8", timeout, windowsHide: true, shell: false, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, ...extraEnv, GREENLIGHT_COMMAND: command, GREENLIGHT_ARGS_JSON: JSON.stringify(args) }
      })
    : spawnSync(command, args, { cwd, env: { ...process.env, ...extraEnv }, encoding: "utf8", timeout, windowsHide: true, shell: false, maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw new Error(`${command} could not run: ${result.error.message}`);
  return { command, args, status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", signal: result.signal ?? null };
}

export function git(repo, args) {
  const result = runCommand("git", args, repo, 30_000);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

export function inspectRepository(config) {
  if (!existsSync(config.repositoryPath) || !statSync(config.repositoryPath).isDirectory()) throw new Error("Configured repositoryPath is not a directory.");
  const repo = realpathSync(config.repositoryPath);
  const branch = git(repo, ["branch", "--show-current"]);
  if (branch === config.baseBranch) throw new Error(`Refusing to edit base branch '${config.baseBranch}'. Check out a dedicated greenlight/* work branch first.`);
  if (!branch.startsWith("greenlight/") && !config.allowNonGreenlightBranch) throw new Error(`Refusing branch '${branch}'. Use a dedicated branch beginning with greenlight/.`);
  const dirty = git(repo, ["status", "--porcelain"]);
  if (dirty) throw new Error("Repository worktree must be clean before a run starts.");
  return { repositoryPath: repo, branch, head: git(repo, ["rev-parse", "HEAD"]), clean: true };
}

function insideRoot(filePath, rootPath) {
  const rel = relative(rootPath, filePath);
  return rel === "" || (!rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && rel !== ".." && !isAbsolute(rel));
}

export function inspectDiff(config) {
  const repo = config.repositoryPath;
  const nameStatus = git(repo, ["diff", "--name-only"]);
  const files = nameStatus ? nameStatus.split(/\r?\n/u).filter(Boolean) : [];
  const stat = git(repo, ["diff", "--numstat"]);
  const changedLines = stat.split(/\r?\n/u).filter(Boolean).reduce((sum, line) => {
    const [added, deleted] = line.split("\t");
    return sum + (Number(added) || 0) + (Number(deleted) || 0);
  }, 0);
  const disallowed = files.filter((file) => {
    const absolute = resolve(repo, file);
    const allowed = config.allowedSourceRoots.some((root) => insideRoot(absolute, resolve(repo, root)));
    return !allowed || /(^|\/)(\.env|.*lock.*|package\.json|.*\.ya?ml|.*\.json)$/iu.test(file);
  });
  const patch = git(repo, ["diff", "--no-ext-diff", "--unified=3"]);
  if (files.length > config.maxChangedFiles) throw new Error(`Patch changed ${files.length} files; limit is ${config.maxChangedFiles}.`);
  if (changedLines > config.maxChangedLines) throw new Error(`Patch changed ${changedLines} lines; limit is ${config.maxChangedLines}.`);
  if (disallowed.length) throw new Error(`Patch touched paths outside the allowed source policy: ${disallowed.join(", ")}`);
  if (!files.length) throw new Error("Tirion did not produce a tracked source diff.");
  return { files, changedLines, patch };
}
