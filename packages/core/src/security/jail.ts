import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { DatabaseContext } from "../db/client.js";

export class SecurityBoundaryError extends Error {
  constructor(message: string) {
    super(`[SecurityBoundaryError] ${message}`);
    this.name = "SecurityBoundaryError";
  }
}

export interface VerificationTrustProof {
  canonicalWorkspace: string;
  issuedAt: string;
  token: string;
}

let activeTrustVerifier:
  | ((proof?: VerificationTrustProof, targetWorkspace?: string) => boolean)
  | null = null;

export function setActiveTrustVerifier(
  verifier: ((proof?: VerificationTrustProof, targetWorkspace?: string) => boolean) | null
): void {
  activeTrustVerifier = verifier;
}

export function getActiveTrustVerifier():
  | ((proof?: VerificationTrustProof, targetWorkspace?: string) => boolean)
  | null {
  return activeTrustVerifier;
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
 * WorkspaceRegistry manages approved workspace roots and explicit verification trust.
 * All workspace roots are resolved to their canonical realpaths on registration.
 *
 * Workspace registration establishes the boundary for safe read/write operations,
 * but does NOT automatically authorize arbitrary or package verification execution.
 * Verification execution requires an explicit, separate user trust grant.
 */
export class WorkspaceRegistry {
  private approvedRoots = new Set<string>();
  private trustedRoots = new Map<string, { trustedAt: string; grantedBy: string }>();
  private hmacSecret = crypto.randomBytes(32);
  private dbCtx?: DatabaseContext;

  constructor(initialRoots: string[] = [], dbCtx?: DatabaseContext) {
    this.dbCtx = dbCtx;
    for (const root of initialRoots) {
      this.registerRoot(root);
    }
    if (this.dbCtx) {
      this.loadTrustFromDb();
    }
    setActiveTrustVerifier((proof, target) => this.verifyTrustProof(proof, target));
  }

  public setDatabaseContext(dbCtx: DatabaseContext): void {
    this.dbCtx = dbCtx;
    this.loadTrustFromDb();
  }

  public loadTrustFromDb(): void {
    if (!this.dbCtx) return;
    try {
      const rows = this.dbCtx.sqlite
        .prepare(
          "SELECT canonical_path, trusted_at, granted_by FROM workspace_trust WHERE revoked_at IS NULL;"
        )
        .all() as Array<{ canonical_path: string; trusted_at: string; granted_by: string }>;
      for (const row of rows) {
        if (fs.existsSync(row.canonical_path)) {
          this.trustedRoots.set(row.canonical_path, {
            trustedAt: row.trusted_at,
            grantedBy: row.granted_by,
          });
        }
      }
    } catch {
      // Table may not exist yet in unmigrated test states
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

  public isVerificationTrusted(workspacePath: string): boolean {
    try {
      const resolved = path.resolve(workspacePath);
      if (!fs.existsSync(resolved)) return false;
      const canonical = fs.realpathSync(resolved);
      if (!this.approvedRoots.has(canonical)) return false;
      return this.trustedRoots.has(canonical);
    } catch {
      return false;
    }
  }

  public grantVerificationTrust(
    workspacePath: string,
    grantedBy: string = "human_user"
  ): { canonicalPath: string; trustedAt: string; grantedBy: string } {
    const canonicalPath = this.registerRoot(workspacePath);
    const trustedAt = new Date().toISOString();
    this.trustedRoots.set(canonicalPath, { trustedAt, grantedBy });

    if (this.dbCtx) {
      this.dbCtx.sqlite
        .prepare(`
          INSERT INTO workspace_trust (canonical_path, trusted_at, granted_by, revoked_at, revocation_reason)
          VALUES (?, ?, ?, NULL, NULL)
          ON CONFLICT(canonical_path) DO UPDATE SET
            trusted_at = excluded.trusted_at,
            granted_by = excluded.granted_by,
            revoked_at = NULL,
            revocation_reason = NULL;
        `)
        .run(canonicalPath, trustedAt, grantedBy);
    }

    return { canonicalPath, trustedAt, grantedBy };
  }

  public revokeVerificationTrust(
    workspacePath: string,
    reason: string = "user_revoked"
  ): { canonicalPath: string; revokedAt: string; reason: string } {
    if (!workspacePath || typeof workspacePath !== "string" || !workspacePath.trim()) {
      throw new SecurityBoundaryError("Workspace path cannot be empty.");
    }
    const resolved = path.resolve(workspacePath.trim());
    if (!fs.existsSync(resolved)) {
      throw new SecurityBoundaryError(`Workspace path does not exist: '${workspacePath}'`);
    }
    const canonicalPath = fs.realpathSync(resolved);
    const revokedAt = new Date().toISOString();
    this.trustedRoots.delete(canonicalPath);

    if (this.dbCtx) {
      this.dbCtx.sqlite
        .prepare(`
          UPDATE workspace_trust
          SET revoked_at = ?, revocation_reason = ?
          WHERE canonical_path = ?;
        `)
        .run(revokedAt, reason, canonicalPath);
    }

    return { canonicalPath, revokedAt, reason };
  }

  public listTrustedWorkspaces(): Array<{
    canonicalPath: string;
    trustedAt: string;
    grantedBy: string;
  }> {
    const list: Array<{ canonicalPath: string; trustedAt: string; grantedBy: string }> = [];
    for (const [canonicalPath, info] of this.trustedRoots.entries()) {
      list.push({
        canonicalPath,
        trustedAt: info.trustedAt,
        grantedBy: info.grantedBy,
      });
    }
    return list;
  }

  public createVerificationTrustProof(workspacePath: string): VerificationTrustProof {
    const resolved = path.resolve(workspacePath);
    if (!fs.existsSync(resolved)) {
      throw new SecurityBoundaryError(`Workspace root does not exist: '${workspacePath}'`);
    }
    const canonical = fs.realpathSync(resolved);
    if (!this.isVerificationTrusted(canonical)) {
      throw new SecurityBoundaryError(
        `Workspace '${canonical}' is not trusted for verification execution. Explicit verification trust must be granted.`
      );
    }
    const issuedAt = new Date().toISOString();
    const token = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(`${canonical}:${issuedAt}`)
      .digest("hex");

    return {
      canonicalWorkspace: canonical,
      issuedAt,
      token,
    };
  }

  public verifyTrustProof(
    proof?: VerificationTrustProof,
    targetWorkspace?: string
  ): boolean {
    // Runtime structural validation: do not rely on TypeScript interface alone
    if (
      !proof ||
      typeof proof !== "object" ||
      typeof proof.canonicalWorkspace !== "string" ||
      typeof proof.issuedAt !== "string" ||
      typeof proof.token !== "string" ||
      !proof.canonicalWorkspace.trim() ||
      !proof.issuedAt.trim() ||
      !proof.token.trim()
    ) {
      return false;
    }

    // Verify timestamp validity and TTL expiration (15 minutes)
    const issuedTime = new Date(proof.issuedAt).getTime();
    if (
      isNaN(issuedTime) ||
      Date.now() - issuedTime > 15 * 60 * 1000 ||
      issuedTime > Date.now() + 60 * 1000
    ) {
      return false;
    }

    if (targetWorkspace) {
      try {
        const canonicalTarget = fs.realpathSync(path.resolve(targetWorkspace));
        if (canonicalTarget !== proof.canonicalWorkspace) {
          return false;
        }
      } catch {
        return false;
      }
    }

    // Workspace must currently possess active, unrevoked verification trust
    if (!this.isVerificationTrusted(proof.canonicalWorkspace)) {
      return false;
    }

    const expectedToken = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(`${proof.canonicalWorkspace}:${proof.issuedAt}`)
      .digest("hex");

    if (proof.token.length !== expectedToken.length) {
      return false;
    }

    try {
      return crypto.timingSafeEqual(
        Buffer.from(proof.token, "utf-8"),
        Buffer.from(expectedToken, "utf-8")
      );
    } catch {
      return false;
    }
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
