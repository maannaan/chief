import fs from "node:fs";
import path from "node:path";

export class SecurityBoundaryError extends Error {
  constructor(message: string) {
    super(`[SecurityBoundaryError] ${message}`);
    this.name = "SecurityBoundaryError";
  }
}

/**
 * SEC-08: Protected Workspace Path Patterns
 * Even inside an approved workspace, sensitive platform directories,
 * configuration, credentials, and source files must never be modified by agents.
 */
export const PROTECTED_PATH_PATTERNS = [
  /^\.git(\/|$)/i,
  /^\.env(\.|$)/i,
  /^node_modules(\/|$)/i,
  /^data(\/|$)/i,
  /\.(db|sqlite|db-wal|db-shm)$/i,
  /^package\.json$/i,
  /^pnpm-workspace\.yaml$/i,
  /^pnpm-lock\.yaml$/i,
  /^tsconfig.*\.json$/i,
  /^packages(\/|$)/i,
  /^apps(\/|$)/i,
];

/**
 * Validates that a path does not target protected infrastructure files.
 */
export function assertNotProtectedPath(
  canonicalTarget: string,
  canonicalWorkspace: string
): void {
  const rel = path.relative(canonicalWorkspace, canonicalTarget);
  const normalizedRel = rel.split(path.sep).join("/");

  for (const pattern of PROTECTED_PATH_PATTERNS) {
    if (pattern.test(normalizedRel)) {
      throw new SecurityBoundaryError(
        `Security violation: Access to protected workspace path '${normalizedRel}' is prohibited.`
      );
    }
  }
}

/**
 * WorkspaceRegistry manages approved workspace roots.
 * All workspace roots are resolved to their canonical realpaths on registration.
 */
export class WorkspaceRegistry {
  private approvedRoots = new Set<string>();

  constructor(initialRoots: string[] = []) {
    for (const root of initialRoots) {
      this.registerRoot(root);
    }
  }

  public registerRoot(workspacePath: string): string {
    if (!workspacePath || typeof workspacePath !== "string" || !workspacePath.trim()) {
      throw new SecurityBoundaryError("Workspace root path cannot be empty.");
    }

    const resolved = path.resolve(workspacePath.trim());
    if (!fs.existsSync(resolved)) {
      throw new SecurityBoundaryError(
        `Cannot register non-existent workspace root: '${workspacePath}'`
      );
    }

    const canonicalRoot = fs.realpathSync(resolved);
    const stat = fs.statSync(canonicalRoot);
    if (!stat.isDirectory()) {
      throw new SecurityBoundaryError(
        `Registered workspace root must be a directory: '${workspacePath}'`
      );
    }

    this.approvedRoots.add(canonicalRoot);
    return canonicalRoot;
  }

  public isApproved(workspacePath: string): boolean {
    try {
      const resolved = path.resolve(workspacePath);
      if (!fs.existsSync(resolved)) return false;
      const canonical = fs.realpathSync(resolved);
      return this.approvedRoots.has(canonical);
    } catch {
      return false;
    }
  }

  public getApprovedRoots(): string[] {
    return Array.from(this.approvedRoots);
  }
}

/**
 * Resolves and asserts that a target path lies strictly inside the approved workspace root.
 * Protects against:
 * - Direct traversal (../)
 * - Absolute paths escaping the workspace
 * - Symlink escapes (symlinks pointing outside the workspace boundary)
 * - Paths that do not exist yet (resolves closest existing ancestor)
 *
 * RESIDUAL TOCTOU RISK NOTICE:
 * Node.js runs in user space without kernel-level filesystem namespaces.
 * Between the time a path's realpath is checked and the time file I/O occurs,
 * an external process could replace a directory component with a symlink.
 * While this defensive control mitigates standard agent operations, it is
 * an application-level guard, NOT an operating-system kernel container.
 */
export function assertPathWithinWorkspace(
  targetPath: string,
  workspaceRoot: string
): string {
  if (!targetPath || typeof targetPath !== "string" || !targetPath.trim()) {
    throw new SecurityBoundaryError("Target path cannot be empty.");
  }
  if (!workspaceRoot || typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
    throw new SecurityBoundaryError("Workspace root cannot be empty.");
  }

  // 1. Resolve workspace root to canonical path
  const resolvedRoot = path.resolve(workspaceRoot);
  if (!fs.existsSync(resolvedRoot)) {
    throw new SecurityBoundaryError(
      `Workspace root does not exist: '${workspaceRoot}'`
    );
  }
  const canonicalRoot = fs.realpathSync(resolvedRoot);

  // 2. Resolve target path against the canonical root
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.normalize(targetPath)
    : path.resolve(canonicalRoot, targetPath);

  // 3. Prevent direct string-prefix escapes before filesystem inspection
  const relativeFromRoot = path.relative(canonicalRoot, resolvedTarget);
  if (relativeFromRoot.startsWith("..") || path.isAbsolute(relativeFromRoot)) {
    throw new SecurityBoundaryError(
      `Path traversal rejected: '${targetPath}' resolves outside workspace root '${canonicalRoot}'`
    );
  }

  // 4. Handle Symlinks & Non-existent paths
  if (fs.existsSync(resolvedTarget)) {
    // Existing file/dir: resolve realpath
    const canonicalTarget = fs.realpathSync(resolvedTarget);
    const rel = path.relative(canonicalRoot, canonicalTarget);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new SecurityBoundaryError(
        `Symlink escape rejected: '${targetPath}' points to '${canonicalTarget}', outside workspace '${canonicalRoot}'`
      );
    }
    return canonicalTarget;
  }

  // Non-existent target (e.g. creating a new file):
  // Walk up to find the closest existing ancestor directory and verify its canonical realpath
  let current = path.dirname(resolvedTarget);
  const remainingComponents: string[] = [path.basename(resolvedTarget)];

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      // Reached filesystem root without finding existing directory
      throw new SecurityBoundaryError(
        `Cannot verify path safety for non-existent hierarchy: '${targetPath}'`
      );
    }
    remainingComponents.unshift(path.basename(current));
    current = parent;
  }

  // Verify the existing ancestor does not escape via symlink
  const canonicalAncestor = fs.realpathSync(current);
  const ancestorRel = path.relative(canonicalRoot, canonicalAncestor);
  if (ancestorRel.startsWith("..") || path.isAbsolute(ancestorRel)) {
    throw new SecurityBoundaryError(
      `Ancestor symlink escape rejected: Parent directory of '${targetPath}' resolves to '${canonicalAncestor}', outside workspace '${canonicalRoot}'`
    );
  }

  // Verify remaining non-existent components have no traversal tokens
  for (const comp of remainingComponents) {
    if (comp === ".." || comp === ".") {
      throw new SecurityBoundaryError(
        `Invalid relative path component in target: '${targetPath}'`
      );
    }
  }

  return path.resolve(canonicalAncestor, ...remainingComponents);
}

/**
 * Safe file reader restricted to workspace
 */
export async function safeReadFile(
  filePath: string,
  workspaceRoot: string
): Promise<string> {
  const safePath = assertPathWithinWorkspace(filePath, workspaceRoot);
  const canonicalRoot = fs.realpathSync(path.resolve(workspaceRoot));
  assertNotProtectedPath(safePath, canonicalRoot);

  if (!fs.existsSync(safePath)) {
    throw new SecurityBoundaryError(`File does not exist: '${filePath}'`);
  }
  const stat = await fs.promises.stat(safePath);
  if (!stat.isFile()) {
    throw new SecurityBoundaryError(`Target is not a regular file: '${filePath}'`);
  }
  return fs.promises.readFile(safePath, "utf-8");
}

/**
 * Safe file writer restricted to workspace
 */
export async function safeWriteFile(
  filePath: string,
  content: string,
  workspaceRoot: string
): Promise<string> {
  const safePath = assertPathWithinWorkspace(filePath, workspaceRoot);
  const canonicalRoot = fs.realpathSync(path.resolve(workspaceRoot));

  // SEC-08: Ensure destination is not a protected path
  assertNotProtectedPath(safePath, canonicalRoot);

  const dir = path.dirname(safePath);

  // Safely ensure parent directory exists
  if (!fs.existsSync(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
  }

  await fs.promises.writeFile(safePath, content, "utf-8");
  return safePath;
}

/**
 * Safe directory listing restricted to workspace
 */
export async function safeListDirectory(
  dirPath: string,
  workspaceRoot: string
): Promise<string[]> {
  const safePath = assertPathWithinWorkspace(dirPath, workspaceRoot);
  const canonicalRoot = fs.realpathSync(path.resolve(workspaceRoot));

  // Block listing protected system directories like .git
  const rel = path.relative(canonicalRoot, safePath);
  if (rel === ".git" || rel.startsWith(".git" + path.sep)) {
    throw new SecurityBoundaryError(
      `Security violation: Directory listing of protected path '${rel}' is prohibited.`
    );
  }

  if (!fs.existsSync(safePath)) {
    throw new SecurityBoundaryError(`Directory does not exist: '${dirPath}'`);
  }
  const stat = await fs.promises.stat(safePath);
  if (!stat.isDirectory()) {
    throw new SecurityBoundaryError(`Target is not a directory: '${dirPath}'`);
  }
  return fs.promises.readdir(safePath);
}
