import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  assertPathWithinWorkspace,
  SecurityBoundaryError,
  type VerificationTrustProof,
  getActiveTrustVerifier,
} from "./jail.js";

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
  trustProof?: VerificationTrustProof;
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
 * SERVER-DEFINED VERIFICATION PROFILES (Phase 4.1)
 * Narrows execution capabilities to explicit, server-controlled verification tasks.
 */
export interface VerificationProfile {
  id: string;
  name: string;
  executable: string;
  fixedArgs: string[];
  maxTimeoutMs: number;
  expectedZeroExit: boolean;
}

export const APPROVED_VERIFICATION_PROFILES: Record<string, VerificationProfile> = {
  test_suite: {
    id: "test_suite",
    name: "Run Automated Test Suite",
    executable: "pnpm",
    fixedArgs: ["test"],
    maxTimeoutMs: 60000,
    expectedZeroExit: true,
  },
  typecheck: {
    id: "typecheck",
    name: "TypeScript Compilation Check",
    executable: "tsc",
    fixedArgs: ["--noEmit"],
    maxTimeoutMs: 30000,
    expectedZeroExit: true,
  },
  git_diff_check: {
    id: "git_diff_check",
    name: "Verify Clean Git Status",
    executable: "git",
    fixedArgs: ["diff", "--check"],
    maxTimeoutMs: 15000,
    expectedZeroExit: true,
  },
};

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
  const normBinary = path.basename(binaryName).replace(/\.(cjs|mjs|js)$/, "");

  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new SecurityBoundaryError("Process arguments must be strings.");
    }
  }

  // 1. GIT RESTRICTIONS
  if (normBinary === "git") {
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
  if (normBinary === "node") {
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
    if (nonFlagArgs.length === 0) {
      throw new SecurityBoundaryError("Execution blocked: Interactive 'node' shell execution is prohibited.");
    }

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
      } else {
        throw new SecurityBoundaryError(
          `Execution blocked: Generic script execution via 'node ${scriptArg}' is prohibited.`
        );
      }
    }
  }

  // 3. PNPM & NPM RESTRICTIONS (SEC-04 & Phase 4.1 Narrowing)
  if (normBinary === "pnpm" || normBinary === "npm") {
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

    // Phase 4.1: Unrestricted generic commands blocked; only verification profiles allowed
    const isVerificationCommand = args.length > 0 && (args[0] === "test" || args[0].startsWith("test"));
    if (!isVerificationCommand) {
      throw new SecurityBoundaryError(
        `Execution blocked: Generic execution of '${binaryName}' is prohibited. Only server-defined verification profiles ('${binaryName} test') are permitted.`
      );
    }
  }

  // 4. TSC RESTRICTIONS
  if (normBinary === "tsc") {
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

  // Verification Trust Enforcement (Phase 4.1 Remediation)
  // Verification commands execute workspace-controlled package scripts and require explicit trust proof
  const normBinary = path.basename(targetExecutable).replace(/\.(cjs|mjs|js)$/, "");
  const isPnpmOrNpm =
    normBinary === "pnpm" ||
    normBinary === "npm" ||
    executable.trim() === "pnpm" ||
    executable.trim() === "npm";

  if (isPnpmOrNpm) {
    if (!options.trustProof) {
      throw new SecurityBoundaryError(
        `Execution blocked: Verification command '${executable.trim()}' requires explicit verification trust proof.`
      );
    }

    // SEC-41: Reject any caller-supplied verifier callback attempt (anti-tamper)
    if ("trustVerifier" in (options as unknown as Record<string, unknown>)) {
      throw new SecurityBoundaryError(
        "Execution blocked: Supplying custom trustVerifier is strictly prohibited."
      );
    }

    // Only use CHIEF's authoritative verification trust validator
    const authoritativeVerifier = getActiveTrustVerifier();
    if (!authoritativeVerifier) {
      throw new SecurityBoundaryError(
        "Execution blocked: No authoritative verification trust verifier is registered in the system."
      );
    }

    const isValid = authoritativeVerifier(options.trustProof, canonicalCwd);
    if (!isValid) {
      throw new SecurityBoundaryError(
        `Execution blocked: Verification trust proof is invalid, forged, or revoked for workspace '${canonicalCwd}'.`
      );
    }
  }

  // 4. Clean environment allowlist (SEC-09)
  const sanitizedEnv = {
    ...scrubEnvironment(process.env),
    ...extraEnv,
  };

  if (signal?.aborted) {
    throw new ProcessExecutionError(
      `Process execution aborted before start: '${executable} ${args.join(" ")}'`,
      null,
      "",
      ""
    );
  }

  const startTime = Date.now();
  let timedOut = false;
  let aborted = false;
  let settled = false;
  let child: ChildProcess | null = null;

  return new Promise<ProcessExecutionResult>((resolve, reject) => {
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
    };

    // SPAWN WITH NEVER SHELL: TRUE, detached: true for process group leadership
    try {
      child = spawn(targetExecutable, args, {
        cwd: canonicalCwd,
        env: sanitizedEnv,
        shell: false,
        detached: true, // Creates a dedicated process group for clean tree termination (SEC-06)
      });
    } catch (err) {
      cleanup();
      return reject(
        new SecurityBoundaryError(
          `Failed to spawn executable '${targetExecutable}': ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      );
    }

    if (!child.pid) {
      cleanup();
      return reject(
        new SecurityBoundaryError(
          `Process '${executable}' failed to start (no PID assigned).`
        )
      );
    }

    const pid = child.pid;

    // 5. Configurable Timeout Enforcer
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(pid);
    }, timeoutMs);

    // 6. External AbortSignal handler (cleaned up on all terminal paths)
    if (signal) {
      onAbort = () => {
        if (aborted) return;
        aborted = true;
        killProcessTree(pid);
      };
      signal.addEventListener("abort", onAbort);
      if (signal.aborted) {
        onAbort();
      }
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
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        return reject(
          new ProcessExecutionError(
            `Process execution aborted: '${executable} ${args.join(" ")}'`,
            -1,
            stdoutBuffer,
            stderrBuffer
          )
        );
      }
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - startTime;
      const exitCode = code ?? (timedOut || aborted ? -1 : 0);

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

      if (aborted) {
        return reject(
          new ProcessExecutionError(
            `Process execution aborted: '${executable} ${args.join(" ")}'`,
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
