import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

function loadEnvironment(file = ".env") {
  if (!existsSync(file)) return;
  for (const rawLine of readFileSync(file, "utf8").replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^(["'])(.*)\1$/u, "$2");
    if (!process.env[key]) process.env[key] = value;
  }
}

export function loadConfig() {
  loadEnvironment();
  const file = resolve(process.env.GREENLIGHT_CONFIG ?? ".greenlightrc.json");
  if (!existsSync(file)) throw new Error(`Config not found: ${file}. Copy .greenlightrc.example.json to .greenlightrc.json first.`);
  const config = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
  const required = ["SONARQUBE_URL", "SONARQUBE_TOKEN", "SONARQUBE_PROJECT_KEY"];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) throw new Error(`Missing required environment values: ${missing.join(", ")}`);
  if (!config.repositoryPath || !Array.isArray(config.allowedSourceRoots) || !config.allowedSourceRoots.length) {
    throw new Error("Config needs repositoryPath and at least one allowedSourceRoots entry.");
  }
  if (!Array.isArray(config.verifyCommands) || config.verifyCommands.length === 0) {
    throw new Error("Configure at least one fixed verifyCommands entry.");
  }
  if (!Number.isInteger(config.maxChangedFiles) || config.maxChangedFiles < 1 || !Number.isInteger(config.maxChangedLines) || config.maxChangedLines < 1) {
    throw new Error("maxChangedFiles and maxChangedLines must be positive integers.");
  }
  config.repositoryPath = resolve(config.repositoryPath);
  config.baseBranch ??= "main";
  config.sonarUrl = process.env.SONARQUBE_URL.replace(/\/+$/u, "");
  config.sonarToken = process.env.SONARQUBE_TOKEN;
  config.sonarProjectKey = process.env.SONARQUBE_PROJECT_KEY;
  config.omegaModel = process.env.OMEGA_MODEL;
  if (!config.omegaModel) throw new Error("Missing required environment value: OMEGA_MODEL (vendor:model, such as openai:gpt-4o-mini).");
  config.runDir = resolve(process.env.GREENLIGHT_RUN_DIR ?? "runs");
  config.runBudgetMinutes ??= 360;
  config.maxIssuesPerRun ??= 1;
  config.issueTypes ??= ["CODE_SMELL", "BUG"];
  return config;
}
