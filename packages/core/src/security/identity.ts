import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { SecurityBoundaryError } from "./jail.js";

export interface ResolvedOperatorIdentity {
  approvedBy: string;
  credentialSessionRef: string;
}

/**
 * Section 2: Tightened Descriptor-Level HMAC Secret Validation & Reading.
 * Eliminates TOCTOU races, unexpected permissions, umask discrepancies, and malformed secrets.
 */
export function loadOrCreateHmacSecret(dataDir?: string): string {
  const isProduction = process.env.NODE_ENV === "production";
  const resolvedDataDir = dataDir ?? path.resolve(process.cwd(), "data");
  const secretPath = path.join(resolvedDataDir, ".chief_hmac_secret");

  // 1. Production Contract
  if (isProduction) {
    const envSecret = process.env.CHIEF_HMAC_SECRET?.trim();
    if (!envSecret || envSecret.length < 32) {
      throw new SecurityBoundaryError(
        "Production configuration error: CHIEF_HMAC_SECRET environment variable is required and must be at least 32 bytes (64 hex characters)."
      );
    }
    return envSecret;
  }

  // Ensure data directory exists
  if (!fs.existsSync(resolvedDataDir)) {
    fs.mkdirSync(resolvedDataDir, { recursive: true });
  }

  // 2. Atomic Creation Accounting for Umask
  if (!fs.existsSync(secretPath)) {
    const rawSecret = crypto.randomBytes(32).toString("hex"); // 64 hex characters
    let fd: number | undefined;
    try {
      fd = fs.openSync(
        secretPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
    } catch (err: any) {
      if (err.code === "EEXIST") {
        // Race condition: file created concurrently, fall through to read
      } else {
        throw err;
      }
    }

    if (fd !== undefined) {
      try {
        // Override any restrictive or permissive process umask directly on the descriptor
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, rawSecret, 0, "utf8");
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  // 3. Descriptor-Bound Opening with O_NOFOLLOW
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let readFd: number;
  try {
    readFd = fs.openSync(secretPath, openFlags);
  } catch (err: any) {
    if (err.code === "ELOOP" || err.code === "EINVAL") {
      throw new SecurityBoundaryError(
        "Security violation: HMAC secret file is a symbolic link or loop."
      );
    }
    throw err;
  }

  try {
    // 4. Tightened fstat(fd) Mode Validation
    const stat = fs.fstatSync(readFd);
    if (!stat.isFile()) {
      throw new SecurityBoundaryError("Security violation: HMAC secret file is not a regular file.");
    }

    // Exact mode validation: Accept strictly 0400 or 0600 (owner only, no execute, no group/world)
    const mode = stat.mode & 0o777;
    if (mode !== 0o400 && mode !== 0o600) {
      throw new SecurityBoundaryError(
        `Security violation: HMAC secret file has unsafe permissions (0${mode.toString(8)}). Must be strictly 0400 or 0600 (owner only, no execute, no group/world).`
      );
    }

    // Reject unexpected file sizes (64 hex chars = 64 bytes, allow up to 128 bytes + newline)
    if (stat.size < 64 || stat.size > 256) {
      throw new SecurityBoundaryError(
        `Security violation: HMAC secret file size (${stat.size} bytes) is outside valid bounds (64 to 256 bytes).`
      );
    }

    // 5. Complete File Read via Loop
    let totalBytesRead = 0;
    const chunks: Buffer[] = [];
    while (totalBytesRead < stat.size) {
      const buf = Buffer.alloc(Math.min(128, stat.size - totalBytesRead));
      const bytesRead = fs.readSync(readFd, buf, 0, buf.length, totalBytesRead);
      if (bytesRead === 0) break;
      totalBytesRead += bytesRead;
      chunks.push(buf.subarray(0, bytesRead));
    }

    const secret = Buffer.concat(chunks).toString("utf8").trim();

    // 6. Malformed Content Rejection
    if (!/^[0-9a-fA-F]{64,128}$/.test(secret)) {
      throw new SecurityBoundaryError(
        "Security violation: HMAC secret content is malformed. Must be a valid hex string of 64 to 128 characters."
      );
    }

    return secret;
  } finally {
    fs.closeSync(readFd);
  }
}

/**
 * Section 1: Resolves authenticated operator subject using distinct identity modes.
 * Caller-supplied identity headers or body fields are strictly rejected.
 */
export function resolveOperatorIdentity(
  request: FastifyRequest,
  rawAuthToken: string,
  hmacSecret: string
): ResolvedOperatorIdentity {
  const isIdpMode = process.env.CHIEF_AUTH_MODE === "idp";
  const isProduction = process.env.NODE_ENV === "production";

  // Reject caller-supplied identity headers
  if (request.headers["x-chief-operator"] || request.headers["x-user-id"]) {
    throw new SecurityBoundaryError(
      "Security violation: Caller-supplied identity headers ('X-Chief-Operator', 'X-User-Id') are prohibited."
    );
  }

  // Reject caller-supplied identity body fields
  const body = request.body as Record<string, unknown> | undefined;
  if (body && ("approvedBy" in body || "approved_by" in body)) {
    throw new SecurityBoundaryError(
      "Security violation: Caller-supplied approver identity in request body is prohibited."
    );
  }

  let approvedBy: string;

  if (isIdpMode) {
    // Mode B: Identity Provider Mode
    const sessionClaims = (request as any).sessionClaims as { sub?: string } | undefined;
    const rawSub = sessionClaims?.sub;

    if (!rawSub || typeof rawSub !== "string" || !rawSub.trim()) {
      throw new SecurityBoundaryError(
        "HTTP 401 InvalidSubject: IdP session token missing valid 'sub' claim."
      );
    }

    const sub = rawSub.trim();
    if (!/^[a-zA-Z0-9_\-\.\:\@]{1,128}$/.test(sub)) {
      throw new SecurityBoundaryError(
        "HTTP 401 InvalidSubject: IdP subject claim is malformed (must be 1-128 alphanumeric characters)."
      );
    }

    // CHIEF_OPERATOR_SUBJECT acts strictly as an Authorization Allowlist Constraint in IdP mode
    const configuredAllowlist = process.env.CHIEF_OPERATOR_SUBJECT?.trim();
    if (configuredAllowlist) {
      const allowedOperators = configuredAllowlist
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      if (allowedOperators.length > 0 && !allowedOperators.includes(sub)) {
        throw new SecurityBoundaryError(
          `HTTP 403 SubjectNotAuthorized: Verified identity 'idp:${sub}' is not authorized by the CHIEF_OPERATOR_SUBJECT policy.`
        );
      }
    }

    approvedBy = `idp:${sub}`;
  } else {
    // Mode A: Static Operator Mode
    const configuredSubject = process.env.CHIEF_OPERATOR_SUBJECT?.trim();

    if (isProduction) {
      if (!configuredSubject || !/^[a-zA-Z0-9_\-\.]{3,64}$/.test(configuredSubject)) {
        throw new SecurityBoundaryError(
          "ConfigurationError: In production mode, CHIEF_OPERATOR_SUBJECT must be configured with a valid operator subject (3-64 characters). Local fallback is prohibited."
        );
      }
      approvedBy = configuredSubject;
    } else {
      approvedBy = configuredSubject || "chief:local_operator";
    }
  }

  // Derive credential session pseudonym without storing or logging the raw token
  const credentialSessionRef = crypto
    .createHmac("sha256", hmacSecret)
    .update(rawAuthToken)
    .digest("hex");

  return { approvedBy, credentialSessionRef };
}
