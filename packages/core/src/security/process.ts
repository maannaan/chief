import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertPathWithinWorkspace, SecurityBoundaryError } from "./jail.js";

export class ProcessExecutionError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number | null,
    public readonly stdout: string,
    public readonly stderr: string
  ) {
    super(message);
    this.name = "ProcessExecutionError";
  }
}

export interface ProcessExecutionOptions {
  executable: string;
  args: string[];
  workspaceRoot: string;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface ProcessExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/**
 * STRICT COMMAND & EXECUTABLE ALLOWLIST
 * Only approved build tools and compilers can be executed.
 */
export const APPROVED_EXECUTABLES = new Set([
  "git",
  "pnpm",
  "npm",
  "node",
  "tsc",
]);

/**
 * STRICT ENVIRONMENT VARIABLE ALLOWLIST (SEC-09)
 * Child processes NEVER inherit the parent's ambient environment.
 * Variables like NODE_OPTIONS, DYLD_*, LD_*, and credentials are completely excluded.
 */
export const ALLOWED_ENV_VARS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "NODE_ENV",
  "LANG",
  "TERM",
]);

/**
 * Resolves an approved executable to an explicitly vetted absolute path (SEC-01).
 * Rejects path traversal, slashes, and workspace-resident binaries.
 */
export function resolveTrustedExecutable(
  executable: string,
  canonicalWorkspace: string
): string {
  if (typeof executable !== "string" || !executable.trim()) {
    throw new SecurityBoundaryError("Executable name cannot be empty.");
  }

  const trimmed = executable.trim();

  // SEC-01: Must not contain any path separators or traversal tokens
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new SecurityBoundaryError(
      `Execution blocked: Path separators and traversal in executable name '${executable}' are strictly forbidden.`
    );
  }

  // SEC-01: Must match approved set exactly
  if (!APPROVED_EXECUTABLES.has(trimmed)) {
    throw new SecurityBoundaryError(
      `Execution blocked: Executable '${trimmed}' is not in the approved allowlist. Allowed: ${Array.from(
        APPROVED_EXECUTABLES
      ).join(", ")}`
    );
  }

  // If executable is node, resolve directly to current trusted Node runtime path
  if (trimmed === "node") {
    return process.execPath;
  }

  // Look only in vetted, trusted system directories
  const trustedDirs = [
    path.dirname(process.execPath),
    "/usr/bin",
    "/bin",
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];

  for (const dir of trustedDirs) {
    const candidate = path.join(dir, trimmed);
    if (fs.existsSync(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && (stat.mode & 0o111) !== 0) {
          const realCandidate = fs.realpathSync(candidate);
          // Verify it does NOT reside inside the workspace
          const rel = path.relative(canonicalWorkspace, realCandidate);
          if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
            throw new SecurityBoundaryError(
              `Execution blocked: Binary '${candidate}' resides inside workspace '${canonicalWorkspace}', which is forbidden.`
            );
          }
          return realCandidate;
        }
      } catch (err) {
        if (err instanceof SecurityBoundaryError) throw err;
      }
    }
  }

  throw new SecurityBoundaryError(
    `Execution blocked: Approved executable '${trimmed}' could not be located in trusted system directories.`
  );
}

/**
 * Validates command arguments against strict, per-executable capability schemas (SEC-04).
 */
export function validateCommandArguments(
  binaryName: string,
  args: string[],
  canonicalWorkspace: string
): void {
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new SecurityBoundaryError("Process arguments must be strings.");
    }
  }

  // 1. GIT RESTRICTIONS
  if (binaryName === "git") {
    if (args.length === 0) {
      throw new SecurityBoundaryError("Execution blocked: 'git' requires a valid subcommand.");
    }

    const ALLOWED_GIT_SUBCOMMANDS = new Set([
      "status",
      "diff",
      "log",
      "branch",
      "rev-parse",
      "show",
    ]);

    const subcommand = args[0];
    if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
      throw new SecurityBoundaryError(
        `Execution blocked: Git subcommand '${subcommand}' is disallowed. Allowed: ${Array.from(
          ALLOWED_GIT_SUBCOMMANDS
        ).join(", ")}`
      );
    }

    // Inspect remaining arguments for injection of config overrides, hooks, fsmonitor, pagers
    for (const arg of args) {
      if (
        arg === "-c" ||
        arg.startsWith("--config") ||
        arg.startsWith("--fsmonitor") ||
        arg.startsWith("--exec-path") ||
        arg === "-p" ||
        arg === "--paginate" ||
        arg.startsWith("--pager")
      ) {
        throw new SecurityBoundaryError(
          `Execution blocked: Dangerous Git flag '${arg}' is strictly prohibited.`
        );
      }

      // Check path arguments do not access .git directly
      if (arg.includes(".git")) {
        throw new SecurityBoundaryError(
          `Execution blocked: Direct operations on '.git' directory are prohibited.`
        );
      }
    }
  }

  // 2. NODE RESTRICTIONS (SEC-04)
  if (binaryName === "node") {
    for (const arg of args) {
      if (
        arg === "-e" ||
        arg === "--eval" ||
        arg === "-r" ||
        arg === "--require" ||
        arg === "--inspect" ||
        arg.startsWith("--inspect=") ||
        arg === "--import" ||
        arg.startsWith("--import=") ||
        arg === "-i" ||
        arg === "--interactive" ||
        arg === "--input-type"
      ) {
        throw new SecurityBoundaryError(
          `Execution blocked: Arbitrary code evaluation via 'node ${arg}' is prohibited.`
        );
      }
    }

    // Node can only execute approved entrypoint files (e.g. test runner), never arbitrary workspace script files
    const nonFlagArgs = args.filter((a) => !a.startsWith("-"));
    for (const scriptArg of nonFlagArgs) {
      // Must not be an arbitrary workspace script created by agents
      if (
        scriptArg.endsWith(".js") ||
        scriptArg.endsWith(".ts") ||
        scriptArg.endsWith(".mjs") ||
        scriptArg.endsWith(".cjs")
      ) {
        // Only allow explicit platform test suites if they exist in source
        const isApprovedPlatformScript =
          scriptArg.includes("test-verification.ts") ||
          scriptArg.includes("test-security.ts");
        if (!isApprovedPlatformScript) {
          throw new SecurityBoundaryError(
            `Execution blocked: Execution of arbitrary script file '${scriptArg}' via 'node' is prohibited.`
          );
        }
      }
    }
  }

  // 3. PNPM & NPM RESTRICTIONS (SEC-04)
  if (binaryName === "pnpm" || binaryName === "npm") {
    const FORBIDDEN_COMMANDS = new Set([
      "exec",
      "dlx",
      "run",
      "init",
      "create",
      "publish",
      "config",
      "install",
    ]);

    for (const arg of args) {
      if (FORBIDDEN_COMMANDS.has(arg)) {
        throw new SecurityBoundaryError(
          `Execution blocked: Package execution command '${binaryName} ${arg}' is prohibited.`
        );
      }
    }
  }

  // 4. TSC RESTRICTIONS
  if (binaryName === "tsc") {
    for (const arg of args) {
      if (arg.startsWith("-p") || arg.startsWith("--project")) {
        // Ensure path argument does not escape workspace
        const targetPath = arg.includes("=") ? arg.split("=")[1] : "";
        if (targetPath) {
          assertPathWithinWorkspace(targetPath, canonicalWorkspace);
        }
      }
    }
  }
}

/**
 * Environment Sanitizer (SEC-09): Constructs a clean environment using ONLY an allowlist.
 */
export function scrubEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const nodeBinDir = path.dirname(process.execPath);
  const cleanPath = `${nodeBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`;

  const sanitized: Record<string, string> = {
    PATH: cleanPath,
    HOME: baseEnv.HOME ?? "/tmp",
    TMPDIR: baseEnv.TMPDIR ?? "/tmp",
    NODE_ENV: baseEnv.NODE_ENV ?? "development",
    LANG: baseEnv.LANG ?? "en_US.UTF-8",
    TERM: baseEnv.TERM ?? "xterm",
  };

  return sanitized;
}

/**
 * Terminates process group and its descendants reliably on macOS / POSIX (SEC-06).
 */
export function killProcessTree(pid: number): void {
  if (typeof pid !== "number" || pid <= 0) return;

  try {
    // Negative PID signals the entire process group
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process already terminated
    }
  }

  setTimeout(() => {
    try {
      if (pid > 0) {
        process.kill(-pid, "SIGKILL");
      }
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already dead
      }
    }
  }, 300);
}

/**
 * Controlled Process Execution Foundation with Full Perimeter Defense
 */
export async function executeControlledCommand(
  options: ProcessExecutionOptions
): Promise<ProcessExecutionResult> {
  const {
    executable,
    args,
    workspaceRoot,
    timeoutMs = 30000,
    extraEnv = {},
    maxOutputBytes = 50 * 1024,
    signal,
  } = options;

  // 1. Verify workspaceRoot is safe and canonical
  const canonicalCwd = assertPathWithinWorkspace(".", workspaceRoot);

  // 2. Resolve trusted executable (SEC-01)
  const targetExecutable = resolveTrustedExecutable(executable, canonicalCwd);
  const binaryName = path.basename(targetExecutable);

  // 3. Strict argument validation (SEC-04)
  validateCommandArguments(binaryName, args, canonicalCwd);

  // 4. Clean environment allowlist (SEC-09)
  const sanitizedEnv = {
    ...scrubEnvironment(process.env),
    ...extraEnv,
  };

  const startTime = Date.now();
  let timedOut = false;
  let child: ChildProcess | null = null;

  return new Promise<ProcessExecutionResult>((resolve, reject) => {
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;

    // SPAWN WITH NEVER SHELL: TRUE, detached: true for process group leadership
    try {
      child = spawn(targetExecutable, args, {
        cwd: canonicalCwd,
        env: sanitizedEnv,
        shell: false,
        detached: true, // Creates a dedicated process group for clean tree termination (SEC-06)
      });
    } catch (err) {
      return reject(
        new SecurityBoundaryError(
          `Failed to spawn executable '${targetExecutable}': ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      );
    }

    if (!child.pid) {
      return reject(
        new SecurityBoundaryError(
          `Process '${executable}' failed to start (no PID assigned).`
        )
      );
    }

    const pid = child.pid;

    // 5. Configurable Timeout Enforcer
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(pid);
    }, timeoutMs);

    // 6. External AbortSignal handler
    if (signal) {
      signal.addEventListener("abort", () => {
        killProcessTree(pid);
      });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBuffer.length < maxOutputBytes) {
        stdoutBuffer += chunk.toString("utf-8");
        if (stdoutBuffer.length >= maxOutputBytes && !stdoutTruncated) {
          stdoutTruncated = true;
          stdoutBuffer = stdoutBuffer.slice(0, maxOutputBytes) + "\n...[stdout truncated at limit]";
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuffer.length < maxOutputBytes) {
        stderrBuffer += chunk.toString("utf-8");
        if (stderrBuffer.length >= maxOutputBytes && !stderrTruncated) {
          stderrTruncated = true;
          stderrBuffer = stderrBuffer.slice(0, maxOutputBytes) + "\n...[stderr truncated at limit]";
        }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startTime;
      const exitCode = code ?? (timedOut ? -1 : 0);

      if (timedOut) {
        return reject(
          new ProcessExecutionError(
            `Process execution timed out after ${timeoutMs}ms: '${executable} ${args.join(
              " "
            )}'`,
            exitCode,
            stdoutBuffer,
            stderrBuffer
          )
        );
      }

      resolve({
        exitCode,
        stdout: stdoutBuffer,
        stderr: stderrBuffer,
        durationMs,
        timedOut,
      });
    });
  });
}
