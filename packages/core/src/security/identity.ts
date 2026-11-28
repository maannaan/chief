import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { jwtVerify, importSPKI, errors as joseErrors } from "jose";
import type { KeyInput } from "jose";
import { SecurityBoundaryError } from "./jail.js";

// ============================================================================
// Typed Error Classes for Identity & Cryptographic Trust Boundaries
// ============================================================================

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export class InvalidSubjectError extends SecurityBoundaryError {
  constructor(message: string = "HTTP 401 InvalidSubject: IdP subject claim is malformed.") {
    super(message);
    this.name = "InvalidSubjectError";
  }
}

export class SubjectNotAuthorizedError extends SecurityBoundaryError {
  constructor(message: string = "HTTP 403 SubjectNotAuthorized: Verified identity is not authorized by the allowlist policy.") {
    super(message);
    this.name = "SubjectNotAuthorizedError";
  }
}

export class InvalidTokenError extends SecurityBoundaryError {
  constructor(message: string = "HTTP 401 Unauthorized: Invalid or unverified token.") {
    super(message);
    this.name = "InvalidTokenError";
  }
}

export class InvalidTokenClaimsError extends InvalidTokenError {
  constructor(message: string = "HTTP 401 InvalidTokenClaims: Token claims are invalid or missing required fields.") {
    super(message);
    this.name = "InvalidTokenClaimsError";
  }
}

// ============================================================================
// Identity Interfaces
// ============================================================================

export interface VerifiedIdpClaims {
  sub: string;
  iss?: string;
  aud?: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  [key: string]: unknown;
}

export interface IdpTokenVerifier {
  readonly verifierName: string;
  verifyToken(rawToken: string): Promise<VerifiedIdpClaims> | VerifiedIdpClaims;
}

export interface ResolvedOperatorIdentity {
  approvedBy: string;
  credentialSessionRef: string;
  verifiedClaims?: VerifiedIdpClaims;
}

// ============================================================================
// StandardJwtVerifier (Production-Grade Verifier via jose@6.2.18)
// ============================================================================

export type SupportedIdpAlgorithm = "RS256" | "ES256" | "HS256";

export interface StandardJwtVerifierOptions {
  algorithm: SupportedIdpAlgorithm;
  verificationKey: string | Uint8Array;
  expectedIssuer: string;
  expectedAudience: string;
  clockTolerance?: string | number;
}

export class StandardJwtVerifier implements IdpTokenVerifier {
  public readonly verifierName = "StandardJwtVerifier";
  private readonly algorithm: SupportedIdpAlgorithm;
  private readonly expectedIssuer: string;
  private readonly expectedAudience: string;
  private readonly clockTolerance: string | number;
  private readonly spkiPem?: string;
  private readonly hsKeyBytes?: Uint8Array;
  private resolvedKey?: KeyInput;
  private keyLoadPromise?: Promise<KeyInput>;

  constructor(options: StandardJwtVerifierOptions) {
    this.algorithm = options.algorithm;
    this.expectedIssuer = options.expectedIssuer;
    this.expectedAudience = options.expectedAudience;
    this.clockTolerance = options.clockTolerance ?? "30s";

    // Bind algorithm strictly to key representation
    if (this.algorithm === "HS256") {
      if (typeof options.verificationKey === "string") {
        if (!/^[0-9a-fA-F]{64}$/.test(options.verificationKey)) {
          throw new ConfigurationError(
            "HS256 verification key must be an exact 64-character hexadecimal string (32 bytes)."
          );
        }
        this.hsKeyBytes = new Uint8Array(Buffer.from(options.verificationKey, "hex"));
      } else if (options.verificationKey instanceof Uint8Array) {
        if (options.verificationKey.length !== 32) {
          throw new ConfigurationError("HS256 verification key bytes must be exactly 32 bytes.");
        }
        this.hsKeyBytes = options.verificationKey;
      } else {
        throw new ConfigurationError("HS256 verification key must be a 64-char hex string or 32-byte Uint8Array.");
      }
      this.resolvedKey = this.hsKeyBytes;
    } else if (this.algorithm === "RS256" || this.algorithm === "ES256") {
      if (typeof options.verificationKey !== "string") {
        throw new ConfigurationError(`${this.algorithm} verification key must be an SPKI PEM public key string.`);
      }
      const pem = options.verificationKey.trim();
      if (pem.includes("BEGIN CERTIFICATE")) {
        throw new ConfigurationError(
          "X.509 certificates are not supported. Verification key must be an SPKI public key starting with '-----BEGIN PUBLIC KEY-----'."
        );
      }
      if (!pem.startsWith("-----BEGIN PUBLIC KEY-----") || !pem.endsWith("-----END PUBLIC KEY-----")) {
        throw new ConfigurationError(
          `${this.algorithm} verification key must be a valid SPKI PEM starting with '-----BEGIN PUBLIC KEY-----' and ending with '-----END PUBLIC KEY-----'.`
        );
      }
      const beginCount = (pem.match(/-----BEGIN PUBLIC KEY-----/g) ?? []).length;
      const endCount = (pem.match(/-----END PUBLIC KEY-----/g) ?? []).length;
      if (beginCount !== 1 || endCount !== 1) {
        throw new ConfigurationError(
          `${this.algorithm} verification key must contain exactly one SPKI public key block.`
        );
      }

      // Assert key type matches algorithm strictly using node:crypto
      let keyObject: crypto.KeyObject;
      try {
        keyObject = crypto.createPublicKey(pem);
      } catch (err: any) {
        throw new ConfigurationError(`Malformed PEM public key for ${this.algorithm}: ${err.message}`);
      }

      if (this.algorithm === "RS256") {
        if (keyObject.asymmetricKeyType !== "rsa") {
          throw new ConfigurationError(
            `Key mismatch: Algorithm is RS256, but provided public key is of type '${keyObject.asymmetricKeyType}'.`
          );
        }
        const keyDetails = keyObject.asymmetricKeyDetails;
        if (!keyDetails?.modulusLength || keyDetails.modulusLength < 2048) {
          throw new ConfigurationError(
            `RS256 public key is too weak: modulusLength is ${keyDetails?.modulusLength ?? "unknown"} bits (minimum 2048 bits required).`
          );
        }
      } else if (this.algorithm === "ES256") {
        if (keyObject.asymmetricKeyType !== "ec") {
          throw new ConfigurationError(
            `Key mismatch: Algorithm is ES256, but provided public key is of type '${keyObject.asymmetricKeyType}'.`
          );
        }
        const keyDetails = keyObject.asymmetricKeyDetails;
        if (keyDetails?.namedCurve !== "prime256v1" && keyDetails?.namedCurve !== "P-256") {
          throw new ConfigurationError(
            `ES256 public key curve must be 'P-256' (prime256v1), got '${keyDetails?.namedCurve}'.`
          );
        }
      }

      this.spkiPem = pem;
    } else {
      throw new ConfigurationError(`Unsupported algorithm '${this.algorithm}'. Must be RS256, ES256, or HS256.`);
    }
  }

  private async loadKey(): Promise<KeyInput> {
    if (this.resolvedKey !== undefined) {
      return this.resolvedKey;
    }
    if (!this.keyLoadPromise) {
      this.keyLoadPromise = importSPKI(this.spkiPem!, this.algorithm)
        .then((imported) => {
          this.resolvedKey = imported;
          return imported;
        })
        .catch((err: any) => {
          this.keyLoadPromise = undefined;
          throw new ConfigurationError(
            `Failed to import ${this.algorithm} SPKI verification key: ${err?.message ?? String(err)}`
          );
        });
    }
    return this.keyLoadPromise;
  }

  public async validateKey(): Promise<void> {
    await this.loadKey();
  }

  public async verifyToken(rawToken: string): Promise<VerifiedIdpClaims> {
    if (!rawToken || typeof rawToken !== "string" || !rawToken.trim()) {
      throw new InvalidTokenError("HTTP 401 Unauthorized: Missing or empty token.");
    }

    // Exact segment check
    const parts = rawToken.split(".");
    if (parts.length !== 3) {
      throw new InvalidTokenError("HTTP 401 Unauthorized: Invalid JWT structure (must have exactly 3 segments).");
    }

    const key = await this.loadKey();

    let result;
    try {
      result = await jwtVerify(rawToken, key, {
        algorithms: [this.algorithm],
        requiredClaims: ["exp", "sub"],
        issuer: this.expectedIssuer,
        audience: this.expectedAudience,
        clockTolerance: this.clockTolerance,
      });
    } catch (err: any) {
      if (err instanceof joseErrors.JWTExpired) {
        throw new InvalidTokenError(`HTTP 401 Unauthorized: TokenExpired (${err.message}).`);
      }
      if (err instanceof joseErrors.JWTClaimValidationFailed) {
        if (err.claim === "nbf") {
          throw new InvalidTokenError(`HTTP 401 Unauthorized: TokenNotYetValid (${err.message}).`);
        }
        if (err.claim === "iss" || err.claim === "aud") {
          throw new InvalidTokenError(`HTTP 401 Unauthorized: InvalidIssuerOrAudience (${err.message}).`);
        }
        if (err.claim === "exp" || err.claim === "sub") {
          throw new InvalidTokenClaimsError(`HTTP 401 InvalidTokenClaims: Missing required claim '${err.claim}'.`);
        }
        throw new InvalidTokenClaimsError(`HTTP 401 InvalidTokenClaims: ${err.message}`);
      }
      if (err instanceof joseErrors.JWSSignatureVerificationFailed) {
        throw new InvalidTokenError(`HTTP 401 Unauthorized: InvalidTokenSignature (${err.message}).`);
      }
      if (err instanceof joseErrors.JWSInvalid || err instanceof joseErrors.JOSEError) {
        throw new InvalidTokenError(`HTTP 401 Unauthorized: InvalidToken (${err.message}).`);
      }
      throw new InvalidTokenError(`HTTP 401 Unauthorized: Verification failed (${err.message}).`);
    }

    const payload = result.payload;

    // Validate integer NumericDate for exp
    if (!Number.isInteger(payload.exp) || (payload.exp as number) <= 0) {
      throw new InvalidTokenClaimsError("HTTP 401 InvalidTokenClaims: Claim 'exp' must be a positive integer NumericDate.");
    }

    // Validate integer NumericDate for nbf if present
    if (payload.nbf !== undefined && (!Number.isInteger(payload.nbf) || (payload.nbf as number) < 0)) {
      throw new InvalidTokenClaimsError("HTTP 401 InvalidTokenClaims: Claim 'nbf' must be a valid integer NumericDate.");
    }

    // Validate bounded subject string format
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    if (!sub || !/^[a-zA-Z0-9_\-\.\:\@]{1,128}$/.test(sub)) {
      throw new InvalidSubjectError(
        "HTTP 401 InvalidSubject: IdP subject claim is malformed (must be 1-128 alphanumeric characters matching /^[a-zA-Z0-9_\\-\\.\\:\\@]{1,128}$/)."
      );
    }

    return payload as VerifiedIdpClaims;
  }
}

// ============================================================================
// HMAC Secret Management (Byte-Level Descriptor Validation)
// ============================================================================

function openExistingSecretFd(secretPath: string): number | null {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    return fs.openSync(secretPath, openFlags);
  } catch (err: any) {
    if (err.code === "ENOENT") {
      return null;
    }
    if (err.code === "ELOOP" || err.code === "EINVAL") {
      throw new SecurityBoundaryError(
        "Security violation: HMAC secret file is a symbolic link or loop."
      );
    }
    throw err;
  }
}

/**
 * Loads or atomically creates the local HMAC secret (32 bytes of entropy encoded as
 * 64 hexadecimal characters).
 *
 * Key byte contract:
 * - `CHIEF_HMAC_SECRET` / `.chief_hmac_secret` stores 32 bytes of entropy encoded as 64 hex characters.
 * - `deriveCredentialSessionRef()` preserves the 64-byte UTF-8 hex string representation for
 *   backward compatibility with persisted `credentialSessionRef` audit digests.
 * - `StandardJwtVerifier` (`HS256`) decodes 64 hex characters into 32 raw bytes.
 */
export function loadOrCreateHmacSecret(dataDir?: string): string {
  const isProduction = process.env.NODE_ENV === "production";
  const resolvedDataDir = dataDir ?? path.resolve(process.cwd(), "data");
  const secretPath = path.join(resolvedDataDir, ".chief_hmac_secret");

  // 1. Production Contract
  if (isProduction) {
    const rawEnvSecret = process.env.CHIEF_HMAC_SECRET;
    if (!rawEnvSecret) {
      throw new ConfigurationError(
        "Production configuration error: CHIEF_HMAC_SECRET environment variable is required."
      );
    }
    // Reject any leading/trailing whitespace or invalid length
    if (!/^[0-9a-fA-F]{64}$/.test(rawEnvSecret)) {
      throw new ConfigurationError(
        "Production configuration error: CHIEF_HMAC_SECRET must be an exact 64-character hexadecimal string without whitespace (32 bytes of entropy encoded as 64 hex characters)."
      );
    }
    return rawEnvSecret;
  }

  // 2. Descriptor-Bound Open first (avoids existsSync TOCTOU on symlinks or existing files)
  let readFd = openExistingSecretFd(secretPath);

  if (readFd === null) {
    // Ensure data directory exists
    if (!fs.existsSync(resolvedDataDir)) {
      fs.mkdirSync(resolvedDataDir, { recursive: true });
    }

    // 3. Atomic Creation Accounting for Umask (Race-Safe O_EXCL Temp File + Atomic Link)
    const rawSecret = crypto.randomBytes(32).toString("hex"); // 32 bytes of entropy encoded as 64 hex characters
    const secretBuf = Buffer.from(rawSecret, "utf8");
    const tempPath = path.join(
      resolvedDataDir,
      `.chief_hmac_secret.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`
    );
    let tempFd: number | undefined;
    let createdTemp = false;
    try {
      tempFd = fs.openSync(
        tempPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      createdTemp = true;
      // Override any restrictive or permissive process umask directly on the descriptor
      fs.fchmodSync(tempFd, 0o600);
      let written = 0;
      while (written < secretBuf.length) {
        written += fs.writeSync(tempFd, secretBuf, written, secretBuf.length - written);
      }
      fs.fsyncSync(tempFd);
      fs.closeSync(tempFd);
      tempFd = undefined;

      try {
        fs.linkSync(tempPath, secretPath);
      } catch (err: any) {
        if (err.code !== "EEXIST") {
          throw err;
        }
        // Race condition: another process won the race and created/linked its secret.
        // Preserve the existing file without replacing or modifying it; reopen and validate below.
      }
    } finally {
      if (tempFd !== undefined) {
        try {
          fs.closeSync(tempFd);
        } catch {}
      }
      if (createdTemp) {
        try {
          fs.unlinkSync(tempPath);
        } catch {}
      }
    }

    readFd = openExistingSecretFd(secretPath);
    if (readFd === null) {
      throw new SecurityBoundaryError(
        "Security violation: HMAC secret file disappeared immediately after creation."
      );
    }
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

    // Exact file size validation: strictly 64, 65 (with LF), or 66 (with CRLF) bytes
    if (stat.size !== 64 && stat.size !== 65 && stat.size !== 66) {
      throw new SecurityBoundaryError(
        `Security violation: HMAC secret file size (${stat.size} bytes) is outside valid bounds (must be exactly 64, 65, or 66 bytes).`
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

    const fileBuffer = Buffer.concat(chunks);
    let secretHex: string;

    if (stat.size === 64) {
      secretHex = fileBuffer.toString("ascii");
      if (!/^[0-9a-fA-F]{64}$/.test(secretHex)) {
        throw new SecurityBoundaryError("Security violation: HMAC secret content must be a 64-character hex string.");
      }
    } else if (stat.size === 65) {
      if (fileBuffer[64] !== 0x0a) {
        throw new SecurityBoundaryError("Security violation: 65-byte HMAC secret file must end with LF (0x0A).");
      }
      secretHex = fileBuffer.subarray(0, 64).toString("ascii");
      if (!/^[0-9a-fA-F]{64}$/.test(secretHex)) {
        throw new SecurityBoundaryError("Security violation: HMAC secret content must be a 64-character hex string.");
      }
    } else {
      // 66 bytes
      if (fileBuffer[64] !== 0x0d || fileBuffer[65] !== 0x0a) {
        throw new SecurityBoundaryError("Security violation: 66-byte HMAC secret file must end with CRLF (0x0D 0x0A).");
      }
      secretHex = fileBuffer.subarray(0, 64).toString("ascii");
      if (!/^[0-9a-fA-F]{64}$/.test(secretHex)) {
        throw new SecurityBoundaryError("Security violation: HMAC secret content must be a 64-character hex string.");
      }
    }

    return secretHex;
  } finally {
    fs.closeSync(readFd);
  }
}

// ============================================================================
// Anti-Spoofing & Identity Resolution
// ============================================================================

export function checkIdentityAntiSpoofing(request: FastifyRequest): void {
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
}

/**
 * Derives the non-reversible audit pseudonym (`credentialSessionRef`) from a raw
 * credential token using the configured HMAC secret.
 *
 * Key byte contract:
 * `loadOrCreateHmacSecret()` provides 32 bytes of entropy encoded as a 64-character hex string.
 * For backward compatibility with existing persisted `audit_logs` `credentialSessionRef` digests,
 * `deriveCredentialSessionRef()` intentionally uses the 64-byte UTF-8 hex string representation
 * (`Buffer.from(hmacSecret, "utf8")`), whereas `StandardJwtVerifier` (`HS256`) uses the
 * 32 decoded raw bytes (`Buffer.from(verificationKey, "hex")`).
 */
export function deriveCredentialSessionRef(rawToken: string, hmacSecret: string): string {
  return crypto
    .createHmac("sha256", Buffer.from(hmacSecret, "utf8"))
    .update(rawToken)
    .digest("hex");
}

export function resolveOperatorIdentity(
  request: FastifyRequest,
  rawAuthToken: string,
  hmacSecret: string,
  options?: {
    verifiedClaims?: VerifiedIdpClaims;
  }
): ResolvedOperatorIdentity {
  const isIdpMode = process.env.CHIEF_AUTH_MODE === "idp";
  const isProduction = process.env.NODE_ENV === "production";

  checkIdentityAntiSpoofing(request);

  let approvedBy: string;

  if (isIdpMode) {
    const claims = options?.verifiedClaims ?? (request as any).sessionClaims;
    const rawSub = claims?.sub;

    if (!rawSub || typeof rawSub !== "string" || !rawSub.trim()) {
      throw new InvalidSubjectError(
        "HTTP 401 InvalidSubject: IdP session token missing valid 'sub' claim."
      );
    }

    const sub = rawSub.trim();
    if (!/^[a-zA-Z0-9_\-\.\:\@]{1,128}$/.test(sub)) {
      throw new InvalidSubjectError(
        "HTTP 401 InvalidSubject: IdP subject claim is malformed (must be 1-128 alphanumeric characters)."
      );
    }

    // CHIEF_OPERATOR_SUBJECT acts strictly as an Authorization Allowlist Constraint in IdP mode
    const configuredAllowlist = process.env.CHIEF_OPERATOR_SUBJECT;
    if (isProduction || configuredAllowlist !== undefined) {
      const trimmed = configuredAllowlist?.trim() ?? "";
      const allowedOperators = trimmed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      if (allowedOperators.length === 0 || !allowedOperators.includes(sub)) {
        throw new SubjectNotAuthorizedError(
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
        throw new ConfigurationError(
          "In production mode, CHIEF_OPERATOR_SUBJECT must be configured with a valid operator subject (3-64 characters). Local fallback is prohibited."
        );
      }
      approvedBy = configuredSubject;
    } else {
      approvedBy = configuredSubject || "chief:local_operator";
    }
  }

  // Derive credential session pseudonym without storing or logging the raw token
  const credentialSessionRef = deriveCredentialSessionRef(rawAuthToken, hmacSecret);

  return { approvedBy, credentialSessionRef, verifiedClaims: options?.verifiedClaims };
}

// ============================================================================
// Server Startup Configuration Validation Contract
// ============================================================================

export interface StartupValidationOptions {
  idpVerifier?: IdpTokenVerifier;
  dataDir?: string;
  authToken?: string;
}

export interface ValidatedStartupConfiguration {
  authMode: "static" | "idp";
  hmacSecret: string;
  idpVerifier?: IdpTokenVerifier;
  staticAuthToken: string;
}

export async function validateStartupConfiguration(
  options?: StartupValidationOptions
): Promise<ValidatedStartupConfiguration> {
  const isProduction = process.env.NODE_ENV === "production";
  const rawAuthMode = process.env.CHIEF_AUTH_MODE?.trim();

  // 1. Auth Mode Validation
  if (rawAuthMode !== undefined && rawAuthMode !== "" && rawAuthMode !== "static" && rawAuthMode !== "idp") {
    throw new ConfigurationError(
      `Unsupported CHIEF_AUTH_MODE '${rawAuthMode}'. Allowed modes are 'static' or 'idp'.`
    );
  }

  if ((rawAuthMode === undefined || rawAuthMode === "") && isProduction) {
    throw new ConfigurationError(
      "In production mode (NODE_ENV=production), CHIEF_AUTH_MODE must be explicitly set ('static' or 'idp'). Unset mode is prohibited."
    );
  }

  const authMode: "static" | "idp" = (rawAuthMode === "idp" ? "idp" : "static");

  // 2. HMAC Secret Validation
  const hmacSecret = loadOrCreateHmacSecret(options?.dataDir);

  // 3. Static Mode Validation
  let staticAuthToken = options?.authToken ?? process.env.CHIEF_AUTH_TOKEN ?? "";
  let idpVerifier: IdpTokenVerifier | undefined;

  if (authMode === "static") {
    if (isProduction) {
      const envAuthToken = process.env.CHIEF_AUTH_TOKEN;
      if (!envAuthToken || envAuthToken.length < 32) {
        throw new ConfigurationError(
          "In production mode with static authentication, CHIEF_AUTH_TOKEN environment variable is required and must be at least 32 characters."
        );
      }
      if (options?.authToken && options.authToken !== envAuthToken) {
        throw new ConfigurationError(
          "In production, options.authToken cannot override CHIEF_AUTH_TOKEN environment variable."
        );
      }
      staticAuthToken = envAuthToken;

      const configuredSubject = process.env.CHIEF_OPERATOR_SUBJECT?.trim();
      if (!configuredSubject || !/^[a-zA-Z0-9_\-\.]{3,64}$/.test(configuredSubject)) {
        throw new ConfigurationError(
          "In production mode, CHIEF_OPERATOR_SUBJECT is required and must match /^[a-zA-Z0-9_\\-\\.]{3,64}$/. Local fallback is prohibited."
        );
      }
    } else {
      if (!staticAuthToken) {
        staticAuthToken = crypto.randomBytes(32).toString("hex");
      }
    }
  }

  // 4. IdP Mode Validation
  if (authMode === "idp") {
    if (isProduction) {
      if (options?.idpVerifier) {
        throw new ConfigurationError(
          "In production, external verifier injection is prohibited. The server strictly uses environment key configuration."
        );
      }

      const rawAlg = process.env.CHIEF_IDP_ALGORITHM?.trim();
      if (rawAlg !== "RS256" && rawAlg !== "ES256" && rawAlg !== "HS256") {
        throw new ConfigurationError(
          "Production IdP requires valid CHIEF_IDP_ALGORITHM ('RS256', 'ES256', or 'HS256')."
        );
      }
      const algorithm = rawAlg as SupportedIdpAlgorithm;

      const issuer = process.env.CHIEF_IDP_ISSUER?.trim();
      if (!issuer) {
        throw new ConfigurationError("Production IdP requires CHIEF_IDP_ISSUER.");
      }

      const audience = process.env.CHIEF_IDP_AUDIENCE?.trim();
      if (!audience) {
        throw new ConfigurationError("Production IdP requires CHIEF_IDP_AUDIENCE.");
      }

      const verificationKey = process.env.CHIEF_IDP_VERIFICATION_KEY;
      if (!verificationKey) {
        throw new ConfigurationError("Production IdP requires CHIEF_IDP_VERIFICATION_KEY.");
      }

      const rawAllowlist = process.env.CHIEF_OPERATOR_SUBJECT?.trim();
      if (!rawAllowlist) {
        throw new ConfigurationError(
          "In production IdP mode, CHIEF_OPERATOR_SUBJECT is mandatory as an operator allowlist constraint."
        );
      }

      const allowedOperators = rawAllowlist
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      if (allowedOperators.length === 0) {
        throw new ConfigurationError(
          "In production IdP mode, CHIEF_OPERATOR_SUBJECT must contain at least one valid operator subject."
        );
      }

      for (const op of allowedOperators) {
        if (!/^[a-zA-Z0-9_\-\.\:\@]{1,128}$/.test(op)) {
          throw new ConfigurationError(
            `In production IdP mode, CHIEF_OPERATOR_SUBJECT entry '${op}' is malformed (must match /^[a-zA-Z0-9_\\-\\.\\:\\@]{1,128}$/).`
          );
        }
      }

      idpVerifier = new StandardJwtVerifier({
        algorithm,
        verificationKey,
        expectedIssuer: issuer,
        expectedAudience: audience,
      });
    } else {
      // Non-production IdP mode
      if (options?.idpVerifier) {
        idpVerifier = options.idpVerifier;
      } else if (process.env.CHIEF_IDP_VERIFICATION_KEY) {
        const rawAlg = process.env.CHIEF_IDP_ALGORITHM?.trim();
        if (rawAlg !== "RS256" && rawAlg !== "ES256" && rawAlg !== "HS256") {
          throw new ConfigurationError(
            "IdP mode with CHIEF_IDP_VERIFICATION_KEY requires valid CHIEF_IDP_ALGORITHM ('RS256', 'ES256', or 'HS256')."
          );
        }
        const algorithm = rawAlg as SupportedIdpAlgorithm;
        const issuer = process.env.CHIEF_IDP_ISSUER?.trim() || "test-issuer";
        const audience = process.env.CHIEF_IDP_AUDIENCE?.trim() || "test-audience";
        idpVerifier = new StandardJwtVerifier({
          algorithm,
          verificationKey: process.env.CHIEF_IDP_VERIFICATION_KEY,
          expectedIssuer: issuer,
          expectedAudience: audience,
        });
      } else {
        throw new ConfigurationError("IdP mode requires an IdpTokenVerifier or CHIEF_IDP_VERIFICATION_KEY.");
      }

      if (process.env.CHIEF_OPERATOR_SUBJECT !== undefined) {
        const nonProdAllowlist = process.env.CHIEF_OPERATOR_SUBJECT.trim();
        if (nonProdAllowlist !== "") {
          const allowed = nonProdAllowlist.split(",").map((s) => s.trim()).filter(Boolean);
          for (const op of allowed) {
            if (!/^[a-zA-Z0-9_\-\.\:\@]{1,128}$/.test(op)) {
              throw new ConfigurationError(
                `CHIEF_OPERATOR_SUBJECT entry '${op}' is malformed (must match /^[a-zA-Z0-9_\\-\\.\\:\\@]{1,128}$/).`
              );
            }
          }
        }
      }
    }

    if (idpVerifier && "validateKey" in idpVerifier && typeof (idpVerifier as any).validateKey === "function") {
      await (idpVerifier as any).validateKey();
    }
  }

  return {
    authMode,
    hmacSecret,
    idpVerifier,
    staticAuthToken,
  };
}
