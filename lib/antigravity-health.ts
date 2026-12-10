import { spawn, type ChildProcessByStdio } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { ProviderHealthResult } from "@get-bb/plugin-sdk/provider-bridge";

const DEFAULT_COMMAND = "agy";
const VERSION_ARGS = ["--version"];
const VERSION_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 2_000;

type AgyRun =
  | { kind: "missing" }
  | { kind: "no-answer" }
  | { kind: "exited"; code: number | null; stdout: string };

function defaultAgyCommands(): string[] {
  return [DEFAULT_COMMAND, join(homedir(), ".local", "bin", "agy")];
}

function runCommand(command: string): Promise<AgyRun> {
  return new Promise((resolve) => {
    let done = false;
    let stdout = "";
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(command, VERSION_ARGS, { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve({ kind: "no-answer" });
      return;
    }

    function finish(run: AgyRun) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(run);
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
        killTimer.unref();
      }
      finish({ kind: "no-answer" });
    }, VERSION_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.resume();
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" ? { kind: "missing" } : { kind: "no-answer" });
    });
    child.on("close", (code) => {
      clearTimeout(killTimer);
      finish({ kind: "exited", code, stdout });
    });
  });
}

async function runAgyVersion(commands: readonly string[]): Promise<AgyRun> {
  let run: AgyRun = { kind: "missing" };
  for (const command of commands) {
    run = await runCommand(command);
    if (run.kind !== "missing") return run;
  }
  return run;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commandsFromOptions(providerOptions: unknown): string[] {
  const launchSpec = isRecord(providerOptions) ? providerOptions.acpLaunchSpec : undefined;
  const command = isRecord(launchSpec) ? launchSpec.command : undefined;
  return typeof command === "string" && command.trim() !== "" && command !== DEFAULT_COMMAND
    ? [command]
    : defaultAgyCommands();
}

function versionFrom(output: string): string | null {
  return output.match(/\d+(?:\.\d+)+[\w.-]*/)?.[0] ?? null;
}

export async function readAntigravityHealth(providerOptions?: unknown): Promise<ProviderHealthResult> {
  const run = await runAgyVersion(commandsFromOptions(providerOptions));
  const installedVersion = run.kind === "exited" && run.code === 0 ? versionFrom(run.stdout) : null;
  const status = run.kind === "missing" ? "not_installed" : installedVersion === null ? "unknown" : "ready";
  return {
    supported: true,
    health: {
      status,
      statusMessage: status === "unknown" ? "agy did not report its version." : null,
      accountEmail: null,
      planLabel: null,
      installedVersion,
      minimumSupportedVersion: null,
      canInstall: false,
      canUpdate: false,
      loginCommand: null,
    },
  };
}
