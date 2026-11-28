import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { SignJWT, generateKeyPair, exportSPKI } from "jose";
import { buildServer } from "./index.js";
import { MockLlmProvider } from "./llm/index.js";
import { missionRoutes } from "./routes/missions.js";
import {
  loadOrCreateHmacSecret,
  deriveCredentialSessionRef,
  resolveOperatorIdentity,
  validateStartupConfiguration,
  ConfigurationError,
  InvalidSubjectError,
  InvalidTokenError,
  InvalidTokenClaimsError,
  SubjectNotAuthorizedError,
  StandardJwtVerifier,
} from "./security/identity.js";
import { SecurityBoundaryError } from "./security/jail.js";
import type { Mission } from "@chief/types";

async function runPhase44Stage4Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 4 Test Suite");
  console.log("  Identity Modes, Cryptographic Trust & Verification");
  console.log("=======================================================\n");

  let passedTests = 0;
  let totalTests = 0;

  async function runTest(name: string, fn: () => Promise<void> | void) {
    totalTests++;
    process.stdout.write(`[TEST ${totalTests}] ${name}... `);
    try {
      await fn();
      console.log("PASSED");
      passedTests++;
    } catch (err) {
      console.log("FAILED");
      console.error(err);
      throw err;
    }
  }

  // -----------------------------------------------------------------
  // PART 1: Descriptor-Level HMAC Secret File Security & Parsing
  // -----------------------------------------------------------------
  console.log("--- PART 1: HMAC Secret File Security & Byte Parsing ---");

  await runTest("loadOrCreateHmacSecret creates exact 64-byte hex secret with descriptor umask correction", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-s4-"));
    const secretPath = path.join(tempDir, ".chief_hmac_secret");

    const secret = loadOrCreateHmacSecret(tempDir);
    assert.strictEqual(secret.length, 64);
    assert.ok(/^[0-9a-fA-F]{64}$/.test(secret));

    const stat = fs.statSync(secretPath);
    assert.strictEqual(stat.size, 64, "File on disk must be exactly 64 bytes");
    assert.strictEqual(stat.mode & 0o777, 0o600, "File permissions must be 0o600");

    // Reading existing file produces identical secret
    const secret2 = loadOrCreateHmacSecret(tempDir);
    assert.strictEqual(secret2, secret);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await runTest("loadOrCreateHmacSecret accepts 64-byte, 65-byte (LF), and 66-byte (CRLF) files", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-parse-"));
    const secretPath = path.join(tempDir, ".chief_hmac_secret");
    const validHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // 1. Exact 64-byte file
    fs.writeFileSync(secretPath, validHex, { mode: 0o600 });
    assert.strictEqual(loadOrCreateHmacSecret(tempDir), validHex);

    // 2. Exact 65-byte file with single LF
    fs.writeFileSync(secretPath, validHex + "\n", { mode: 0o600 });
    assert.strictEqual(loadOrCreateHmacSecret(tempDir), validHex);

    // 3. Exact 66-byte file with single CRLF
    fs.writeFileSync(secretPath, validHex + "\r\n", { mode: 0o600 });
    assert.strictEqual(loadOrCreateHmacSecret(tempDir), validHex);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await runTest("loadOrCreateHmacSecret strictly rejects invalid sizes and malformed whitespace", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-invalid-"));
    const secretPath = path.join(tempDir, ".chief_hmac_secret");
    const validHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // Truncated (63 bytes)
    fs.writeFileSync(secretPath, validHex.slice(0, 63), { mode: 0o600 });
    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("outside valid bounds")
    );

    // Too long (67 bytes)
    fs.writeFileSync(secretPath, validHex + "   ", { mode: 0o600 });
    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("outside valid bounds")
    );

    // Multiple newlines (66 bytes: 64 hex + \n\n)
    fs.writeFileSync(secretPath, validHex + "\n\n", { mode: 0o600 });
    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("must end with CRLF")
    );

    // Non-hex characters (64 bytes)
    fs.writeFileSync(secretPath, validHex.slice(0, 63) + "Z", { mode: 0o600 });
    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("must be a 64-character hex string")
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await runTest("loadOrCreateHmacSecret rejects unsafe permissions (0o500, 0o640, 0o777)", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-perm-"));
    const secretPath = path.join(tempDir, ".chief_hmac_secret");
    const validHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    fs.writeFileSync(secretPath, validHex, { mode: 0o600 });

    // 0o500 (owner execute)
    fs.chmodSync(secretPath, 0o500);
    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("unsafe permissions")
    );

    // 0o640 (group read)
    fs.chmodSync(secretPath, 0o640);
    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("unsafe permissions")
    );

    // 0o400 (owner read-only) is permitted
    fs.chmodSync(secretPath, 0o400);
    assert.strictEqual(loadOrCreateHmacSecret(tempDir), validHex);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await runTest("loadOrCreateHmacSecret concurrent creation is race-safe and link-atomic", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-concurrent-"));
    const secretPath = path.join(tempDir, ".chief_hmac_secret");

    // Run 10 parallel invocations simultaneously on a non-existent secret
    const results = await Promise.all(
      Array.from({ length: 10 }, () => Promise.resolve().then(() => loadOrCreateHmacSecret(tempDir)))
    );

    // All must return the exact same 64-hex string
    const first = results[0];
    assert.strictEqual(first.length, 64);
    assert.ok(/^[0-9a-fA-F]{64}$/.test(first));
    for (const r of results) {
      assert.strictEqual(r, first, "All concurrent callers must receive identical secret");
    }

    // Verify file on disk
    const stat = fs.statSync(secretPath);
    assert.strictEqual(stat.size, 64);
    assert.strictEqual(stat.mode & 0o777, 0o600);

    // Confirm no temp files left behind
    const remainingFiles = fs.readdirSync(tempDir);
    assert.deepStrictEqual(remainingFiles, [".chief_hmac_secret"]);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------
  // PART 2: Startup Configuration Validation & Fail-Closed Boundaries
  // -----------------------------------------------------------------
  console.log("\n--- PART 2: Startup Configuration Validation ---");

  await runTest("validateStartupConfiguration rejects unsupported CHIEF_AUTH_MODE", async () => {
    const prev = process.env.CHIEF_AUTH_MODE;
    process.env.CHIEF_AUTH_MODE = "oauth";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("Unsupported CHIEF_AUTH_MODE")
    );
    if (prev) process.env.CHIEF_AUTH_MODE = prev;
    else delete process.env.CHIEF_AUTH_MODE;
  });

  await runTest("validateStartupConfiguration enforces production fail-closed rules", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAuthMode = process.env.CHIEF_AUTH_MODE;
    const prevSubject = process.env.CHIEF_OPERATOR_SUBJECT;
    const prevHmac = process.env.CHIEF_HMAC_SECRET;
    const prevToken = process.env.CHIEF_AUTH_TOKEN;

    process.env.NODE_ENV = "production";

    // 1. Missing CHIEF_AUTH_MODE in production
    delete process.env.CHIEF_AUTH_MODE;
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_AUTH_MODE must be explicitly set")
    );

    // 2. Production static mode without CHIEF_HMAC_SECRET
    process.env.CHIEF_AUTH_MODE = "static";
    delete process.env.CHIEF_HMAC_SECRET;
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_HMAC_SECRET environment variable is required")
    );

    // 3. Production CHIEF_HMAC_SECRET with whitespace or invalid length (no .trim())
    process.env.CHIEF_HMAC_SECRET = " 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef ";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("exact 64-character hexadecimal string without whitespace")
    );

    process.env.CHIEF_HMAC_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // 4. Production static mode without CHIEF_AUTH_TOKEN
    delete process.env.CHIEF_AUTH_TOKEN;
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_AUTH_TOKEN environment variable is required")
    );

    // 5. Injected options.authToken cannot bypass required CHIEF_AUTH_TOKEN in production
    await assert.rejects(
      async () => validateStartupConfiguration({ authToken: "injected_token_that_bypasses_env_1234567890" }),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_AUTH_TOKEN environment variable is required")
    );

    process.env.CHIEF_AUTH_TOKEN = "production_secret_auth_token_at_least_32_chars_long";

    // 6. Production static mode without CHIEF_OPERATOR_SUBJECT
    delete process.env.CHIEF_OPERATOR_SUBJECT;
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_OPERATOR_SUBJECT is required")
    );

    // 7. Production IdP mode missing required issuer/audience/algorithm/key/allowlist
    process.env.CHIEF_AUTH_MODE = "idp";
    delete process.env.CHIEF_IDP_ALGORITHM;
    delete process.env.CHIEF_IDP_ISSUER;
    delete process.env.CHIEF_IDP_AUDIENCE;
    delete process.env.CHIEF_IDP_VERIFICATION_KEY;
    delete process.env.CHIEF_OPERATOR_SUBJECT;

    // External verifier injection rejected in production
    await assert.rejects(
      async () => validateStartupConfiguration({ idpVerifier: { verifierName: "Mock", verifyToken: () => ({} as any) } }),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("external verifier injection is prohibited")
    );

    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_IDP_ALGORITHM")
    );

    // 8. Production IdP allowlist fail-closed rules
    process.env.CHIEF_IDP_ALGORITHM = "HS256";
    process.env.CHIEF_IDP_ISSUER = "https://auth.prod.chief";
    process.env.CHIEF_IDP_AUDIENCE = "chief-prod";
    process.env.CHIEF_IDP_VERIFICATION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // Unset allowlist
    delete process.env.CHIEF_OPERATOR_SUBJECT;
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_OPERATOR_SUBJECT is mandatory")
    );

    // Empty string allowlist
    process.env.CHIEF_OPERATOR_SUBJECT = "";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_OPERATOR_SUBJECT is mandatory")
    );

    // Whitespace only allowlist
    process.env.CHIEF_OPERATOR_SUBJECT = "   ";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_OPERATOR_SUBJECT is mandatory")
    );

    // Empty commas allowlist
    process.env.CHIEF_OPERATOR_SUBJECT = ",,,";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("must contain at least one valid operator subject")
    );

    // Whitespace commas allowlist
    process.env.CHIEF_OPERATOR_SUBJECT = " , , ";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("must contain at least one valid operator subject")
    );

    // Malformed subject in allowlist (spaces)
    process.env.CHIEF_OPERATOR_SUBJECT = "alice, bad operator with spaces";
    await assert.rejects(
      async () => validateStartupConfiguration(),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("malformed")
    );

    // Valid allowlist in production succeeds
    process.env.CHIEF_OPERATOR_SUBJECT = "alice,bob_operator:123";
    const prodConfig = await validateStartupConfiguration();
    assert.strictEqual(prodConfig.authMode, "idp");
    assert.ok(prodConfig.idpVerifier);

    // Restore env
    delete process.env.CHIEF_IDP_ALGORITHM;
    delete process.env.CHIEF_IDP_ISSUER;
    delete process.env.CHIEF_IDP_AUDIENCE;
    delete process.env.CHIEF_IDP_VERIFICATION_KEY;
    process.env.NODE_ENV = prevNodeEnv || "test";
    if (prevAuthMode) process.env.CHIEF_AUTH_MODE = prevAuthMode; else delete process.env.CHIEF_AUTH_MODE;
    if (prevSubject) process.env.CHIEF_OPERATOR_SUBJECT = prevSubject; else delete process.env.CHIEF_OPERATOR_SUBJECT;
    if (prevHmac) process.env.CHIEF_HMAC_SECRET = prevHmac; else delete process.env.CHIEF_HMAC_SECRET;
    if (prevToken) process.env.CHIEF_AUTH_TOKEN = prevToken; else delete process.env.CHIEF_AUTH_TOKEN;
  });

  // -----------------------------------------------------------------
  // PART 3: StandardJwtVerifier & Cryptographic Token Claims
  // -----------------------------------------------------------------
  console.log("\n--- PART 3: Cryptographic JWT Claims Verification (RS256, ES256, HS256) ---");

  const testIssuer = "https://auth.chief.local";
  const testAudience = "chief-control-plane";
  const testHsSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const hsVerifier = new StandardJwtVerifier({
    algorithm: "HS256",
    verificationKey: testHsSecret,
    expectedIssuer: testIssuer,
    expectedAudience: testAudience,
  });

  await runTest("StandardJwtVerifier verifies valid HS256 token and enforces requiredClaims ['exp', 'sub']", async () => {
    const rawKey = new Uint8Array(Buffer.from(testHsSecret, "hex"));
    const token = await new SignJWT({ sub: "alice_operator" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rawKey);

    const claims = await hsVerifier.verifyToken(token);
    assert.strictEqual(claims.sub, "alice_operator");
    assert.strictEqual(claims.iss, testIssuer);
    assert.ok(Number.isInteger(claims.exp));
  });

  await runTest("StandardJwtVerifier rejects missing exp or sub with InvalidTokenClaimsError", async () => {
    const rawKey = new Uint8Array(Buffer.from(testHsSecret, "hex"));

    // Missing exp
    const noExpToken = await new SignJWT({ sub: "alice_operator" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .sign(rawKey);

    await assert.rejects(
      async () => hsVerifier.verifyToken(noExpToken),
      (err: Error) => err instanceof InvalidTokenClaimsError && err.message.includes("exp")
    );

    // Missing sub
    const noSubToken = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rawKey);

    await assert.rejects(
      async () => hsVerifier.verifyToken(noSubToken),
      (err: Error) => err instanceof InvalidTokenClaimsError && err.message.includes("sub")
    );
  });

  await runTest("StandardJwtVerifier rejects non-integer NumericDate for exp and nbf", async () => {
    const rawKey = new Uint8Array(Buffer.from(testHsSecret, "hex"));

    // Float exp (in the future so jose jwtVerify passes time check and lands in integer check)
    const floatExpToken = await new SignJWT({ sub: "alice_operator", exp: Math.floor(Date.now() / 1000) + 3600.5 })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .sign(rawKey);

    await assert.rejects(
      async () => hsVerifier.verifyToken(floatExpToken),
      (err: Error) => err instanceof InvalidTokenClaimsError && err.message.includes("integer NumericDate")
    );

    // Float nbf
    const floatNbfToken = await new SignJWT({ sub: "alice_operator", nbf: Math.floor(Date.now() / 1000) - 10.5 })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rawKey);

    await assert.rejects(
      async () => hsVerifier.verifyToken(floatNbfToken),
      (err: Error) => err instanceof InvalidTokenClaimsError && err.message.includes("integer NumericDate")
    );
  });

  await runTest("StandardJwtVerifier rejects malformed structures, base64url corruption, and alg: 'none'", async () => {
    // 2 segments
    await assert.rejects(
      async () => hsVerifier.verifyToken("header.payload"),
      (err: Error) => err instanceof InvalidTokenError && err.message.includes("3 segments")
    );

    // 4 segments
    await assert.rejects(
      async () => hsVerifier.verifyToken("header.payload.sig.extra"),
      (err: Error) => err instanceof InvalidTokenError && err.message.includes("3 segments")
    );

    // Corrupted base64url
    await assert.rejects(
      async () => hsVerifier.verifyToken("not_valid_base64.not_valid_payload.not_valid_sig"),
      (err: Error) => err instanceof InvalidTokenError
    );

    // alg: "none"
    const unsignedToken = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "alice", iss: testIssuer, aud: testAudience, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.`;
    await assert.rejects(
      async () => hsVerifier.verifyToken(unsignedToken),
      (err: Error) => err instanceof InvalidTokenError
    );
  });

  await runTest("StandardJwtVerifier rejects issuer or audience mismatch and supports audience array", async () => {
    const rawKey = new Uint8Array(Buffer.from(testHsSecret, "hex"));

    // Issuer mismatch
    const badIssToken = await new SignJWT({ sub: "alice_operator" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("https://wrong-issuer.com")
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rawKey);

    await assert.rejects(
      async () => hsVerifier.verifyToken(badIssToken),
      (err: Error) => err instanceof InvalidTokenError && err.message.includes("InvalidIssuerOrAudience")
    );

    // Audience array match
    const audArrayToken = await new SignJWT({ sub: "alice_operator" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(["client-app", testAudience])
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rawKey);

    const verified = await hsVerifier.verifyToken(audArrayToken);
    assert.strictEqual(verified.sub, "alice_operator");
  });

  await runTest("StandardJwtVerifier supports asymmetric RS256 and ES256 and rejects algorithm confusion", async () => {
    // Generate real RS256 keypair
    const { publicKey: rsaPub, privateKey: rsaPriv } = await generateKeyPair("RS256");
    const rsaSpki = await exportSPKI(rsaPub);

    const rsaVerifier = new StandardJwtVerifier({
      algorithm: "RS256",
      verificationKey: rsaSpki,
      expectedIssuer: testIssuer,
      expectedAudience: testAudience,
    });

    const rsaToken = await new SignJWT({ sub: "rsa_user" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rsaPriv);

    const rsaClaims = await rsaVerifier.verifyToken(rsaToken);
    assert.strictEqual(rsaClaims.sub, "rsa_user");

    // Algorithm confusion: trying to verify HS256 token against RS256 verifier
    const rawHsKey = new Uint8Array(Buffer.from(testHsSecret, "hex"));
    const hsTokenWithRsaPayload = await new SignJWT({ sub: "rsa_user" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rawHsKey);

    await assert.rejects(
      async () => rsaVerifier.verifyToken(hsTokenWithRsaPayload),
      (err: Error) => err instanceof InvalidTokenError
    );

    // Generate real ES256 keypair
    const { publicKey: esPub, privateKey: esPriv } = await generateKeyPair("ES256");
    const esSpki = await exportSPKI(esPub);

    const esVerifier = new StandardJwtVerifier({
      algorithm: "ES256",
      verificationKey: esSpki,
      expectedIssuer: testIssuer,
      expectedAudience: testAudience,
    });

    const esToken = await new SignJWT({ sub: "es_user" })
      .setProtectedHeader({ alg: "ES256" })
      .setIssuer(testIssuer)
      .setAudience(testAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(esPriv);

    const esClaims = await esVerifier.verifyToken(esToken);
    assert.strictEqual(esClaims.sub, "es_user");
  });

  await runTest("StandardJwtVerifier strictly rejects X.509 certificates, weak RSA keys, and non-P-256 EC curves", async () => {
    // 1. X.509 Certificate rejection
    const mockCert = "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0\n-----END CERTIFICATE-----";
    assert.throws(
      () => new StandardJwtVerifier({
        algorithm: "RS256",
        verificationKey: mockCert,
        expectedIssuer: testIssuer,
        expectedAudience: testAudience,
      }),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("X.509 certificates are not supported")
    );

    // 2. Weak RSA key (< 2048 bits, e.g. 1024-bit RSA key)
    const { publicKey: weakRsa } = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
    const weakRsaPem = weakRsa.export({ type: "spki", format: "pem" }).toString();
    assert.throws(
      () => new StandardJwtVerifier({
        algorithm: "RS256",
        verificationKey: weakRsaPem,
        expectedIssuer: testIssuer,
        expectedAudience: testAudience,
      }),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("modulusLength is 1024 bits")
    );

    // 3. Non-P-256 curve (e.g. secp384r1 / P-384)
    const { publicKey: p384Key } = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const p384Pem = p384Key.export({ type: "spki", format: "pem" }).toString();
    assert.throws(
      () => new StandardJwtVerifier({
        algorithm: "ES256",
        verificationKey: p384Pem,
        expectedIssuer: testIssuer,
        expectedAudience: testAudience,
      }),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("ES256 public key curve must be 'P-256'")
    );

    // 4. Multiple concatenated SPKI PEM blocks rejected
    const { publicKey: rsaValid } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaValidPem = rsaValid.export({ type: "spki", format: "pem" }).toString().trim();
    assert.throws(
      () => new StandardJwtVerifier({
        algorithm: "RS256",
        verificationKey: `${rsaValidPem}\n${rsaValidPem}`,
        expectedIssuer: testIssuer,
        expectedAudience: testAudience,
      }),
      (err: Error) => err instanceof ConfigurationError && err.message.includes("exactly one SPKI public key block")
    );
  });

  await runTest("Startup fails before listening on invalid RS256/ES256 keys and X.509 certificates", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAuthMode = process.env.CHIEF_AUTH_MODE;
    const prevAlg = process.env.CHIEF_IDP_ALGORITHM;
    const prevIss = process.env.CHIEF_IDP_ISSUER;
    const prevAud = process.env.CHIEF_IDP_AUDIENCE;
    const prevKey = process.env.CHIEF_IDP_VERIFICATION_KEY;
    const prevSub = process.env.CHIEF_OPERATOR_SUBJECT;
    const prevHmac = process.env.CHIEF_HMAC_SECRET;

    const startupDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-startup-key-"));
    const dbPathStartup = path.join(startupDir, "startup.db");

    const { publicKey: rsa2048 } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsa2048Pem = rsa2048.export({ type: "spki", format: "pem" }).toString();
    const { publicKey: rsa1024 } = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
    const rsa1024Pem = rsa1024.export({ type: "spki", format: "pem" }).toString();
    const { publicKey: ecP256 } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecP256Pem = ecP256.export({ type: "spki", format: "pem" }).toString();
    const { publicKey: ecP384 } = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const ecP384Pem = ecP384.export({ type: "spki", format: "pem" }).toString();
    const mockCert = "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0\n-----END CERTIFICATE-----";

    try {
      process.env.NODE_ENV = "production";
      process.env.CHIEF_AUTH_MODE = "idp";
      process.env.CHIEF_IDP_ISSUER = testIssuer;
      process.env.CHIEF_IDP_AUDIENCE = testAudience;
      process.env.CHIEF_OPERATOR_SUBJECT = "alice_operator";
      process.env.CHIEF_HMAC_SECRET = testHsSecret;

      const invalidCases: Array<{ alg: string; key: string; expected: string }> = [
        { alg: "RS256", key: mockCert, expected: "X.509 certificates are not supported" },
        { alg: "ES256", key: mockCert, expected: "X.509 certificates are not supported" },
        { alg: "RS256", key: rsa1024Pem, expected: "modulusLength is 1024 bits" },
        { alg: "RS256", key: ecP256Pem, expected: "Key mismatch: Algorithm is RS256" },
        { alg: "ES256", key: rsa2048Pem, expected: "Key mismatch: Algorithm is ES256" },
        { alg: "ES256", key: ecP384Pem, expected: "ES256 public key curve must be 'P-256'" },
        { alg: "RS256", key: "-----BEGIN PUBLIC KEY-----\nnot-valid-base64!!\n-----END PUBLIC KEY-----", expected: "Malformed PEM public key" },
      ];

      for (const tc of invalidCases) {
        process.env.CHIEF_IDP_ALGORITHM = tc.alg;
        process.env.CHIEF_IDP_VERIFICATION_KEY = tc.key;
        await assert.rejects(
          async () => buildServer({ dbPath: dbPathStartup, dataDir: startupDir }),
          (err: Error) => err instanceof ConfigurationError && err.message.includes(tc.expected),
          `Expected startup failure for ${tc.alg} (${tc.expected})`
        );
      }

      // Valid RS256 and ES256 SPKI keys succeed during startup (awaiting importSPKI)
      process.env.CHIEF_IDP_ALGORITHM = "RS256";
      process.env.CHIEF_IDP_VERIFICATION_KEY = rsa2048Pem;
      const rsCfg = await validateStartupConfiguration({ dataDir: startupDir });
      assert.strictEqual(rsCfg.authMode, "idp");

      process.env.CHIEF_IDP_ALGORITHM = "ES256";
      process.env.CHIEF_IDP_VERIFICATION_KEY = ecP256Pem;
      const esCfg = await validateStartupConfiguration({ dataDir: startupDir });
      assert.strictEqual(esCfg.authMode, "idp");
    } finally {
      fs.rmSync(startupDir, { recursive: true, force: true });
      process.env.NODE_ENV = prevNodeEnv || "test";
      if (prevAuthMode !== undefined) process.env.CHIEF_AUTH_MODE = prevAuthMode; else delete process.env.CHIEF_AUTH_MODE;
      if (prevAlg !== undefined) process.env.CHIEF_IDP_ALGORITHM = prevAlg; else delete process.env.CHIEF_IDP_ALGORITHM;
      if (prevIss !== undefined) process.env.CHIEF_IDP_ISSUER = prevIss; else delete process.env.CHIEF_IDP_ISSUER;
      if (prevAud !== undefined) process.env.CHIEF_IDP_AUDIENCE = prevAud; else delete process.env.CHIEF_IDP_AUDIENCE;
      if (prevKey !== undefined) process.env.CHIEF_IDP_VERIFICATION_KEY = prevKey; else delete process.env.CHIEF_IDP_VERIFICATION_KEY;
      if (prevSub !== undefined) process.env.CHIEF_OPERATOR_SUBJECT = prevSub; else delete process.env.CHIEF_OPERATOR_SUBJECT;
      if (prevHmac !== undefined) process.env.CHIEF_HMAC_SECRET = prevHmac; else delete process.env.CHIEF_HMAC_SECRET;
    }
  });

  await runTest("HMAC key byte contract: deriveCredentialSessionRef preserves UTF-8 hex string compatibility while HS256 uses 32 decoded bytes", async () => {
    const secretHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const sampleToken = "sample-credential-token";

    // Explicit UTF-8 contract preserves existing Stage 2/4 persisted credentialSessionRef values
    const expectedCompat = crypto.createHmac("sha256", secretHex).update(sampleToken).digest("hex");
    const derived = deriveCredentialSessionRef(sampleToken, secretHex);
    assert.strictEqual(derived, expectedCompat);

    // Explicitly distinct from 32-byte raw hex-decoded key (documented for migration decision)
    const rawHexDecoded = crypto.createHmac("sha256", Buffer.from(secretHex, "hex")).update(sampleToken).digest("hex");
    assert.notStrictEqual(derived, rawHexDecoded);
  });

  await runTest("loadOrCreateHmacSecret multi-process concurrent creation preserves winner without corruption", async () => {
    const mpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-mp-"));
    const secretPath = path.join(mpDir, ".chief_hmac_secret");
    const thisFileDir = path.dirname(fileURLToPath(import.meta.url));
    const tsxLoader = import.meta.resolve("tsx");
    const identityModuleUrl = new URL("./security/identity.js", import.meta.url).href;

    const childScript = `
      import { loadOrCreateHmacSecret } from ${JSON.stringify(identityModuleUrl)};
      const s = loadOrCreateHmacSecret(${JSON.stringify(mpDir)});
      process.stdout.write(s);
    `;

    const runChild = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--import", tsxLoader, "--input-type=module", "-e", childScript],
          {
            cwd: path.resolve(thisFileDir, ".."),
            env: { ...process.env, NODE_ENV: "test" },
            stdio: ["ignore", "pipe", "pipe"],
          }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) {
            reject(new Error(`Child exited with code ${code}: ${stderr}`));
          } else {
            resolve(stdout.trim());
          }
        });
      });

    // 1. Spawn 6 parallel OS processes racing on first-run secret creation
    const results = await Promise.all(Array.from({ length: 6 }, () => runChild()));
    const winner = results[0];
    assert.ok(/^[0-9a-fA-F]{64}$/.test(winner), "Winner must be 64-char hex");
    for (const r of results) {
      assert.strictEqual(r, winner, "All concurrent processes must observe identical winning secret");
    }
    assert.deepStrictEqual(fs.readdirSync(mpDir), [".chief_hmac_secret"]);

    // 2. Existing 0o400 secret is never replaced or corrupted on subsequent / concurrent calls
    fs.chmodSync(secretPath, 0o400);
    const preserved = await Promise.all(Array.from({ length: 4 }, () => runChild()));
    for (const r of preserved) {
      assert.strictEqual(r, winner, "Existing 0o400 secret must be preserved verbatim");
    }
    assert.strictEqual(fs.statSync(secretPath).mode & 0o777, 0o400);

    fs.rmSync(mpDir, { recursive: true, force: true });
  });

  await runTest("CHIEF_OPERATOR_SUBJECT empty/whitespace/unset fails closed in every IdP and production mode", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAuthMode = process.env.CHIEF_AUTH_MODE;
    const prevSubject = process.env.CHIEF_OPERATOR_SUBJECT;
    const prevHmac = process.env.CHIEF_HMAC_SECRET;
    const prevToken = process.env.CHIEF_AUTH_TOKEN;
    const prevAlg = process.env.CHIEF_IDP_ALGORITHM;
    const prevIss = process.env.CHIEF_IDP_ISSUER;
    const prevAud = process.env.CHIEF_IDP_AUDIENCE;
    const prevKey = process.env.CHIEF_IDP_VERIFICATION_KEY;

    const prodDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-prod-subj-"));
    const prodDbPath = path.join(prodDir, "prod.db");
    const prodWs = path.join(prodDir, "ws");
    fs.mkdirSync(prodWs, { recursive: true });

    try {
      // 1. Production IdP: resolveOperatorIdentity rejects unset, empty, whitespace, commas
      process.env.NODE_ENV = "production";
      process.env.CHIEF_AUTH_MODE = "idp";
      for (const badAllowlist of [undefined, "", "   ", "\t\n", ",,,", " , , "]) {
        if (badAllowlist === undefined) delete process.env.CHIEF_OPERATOR_SUBJECT;
        else process.env.CHIEF_OPERATOR_SUBJECT = badAllowlist;

        assert.throws(
          () => resolveOperatorIdentity(
            { headers: {}, body: {} } as any,
            "tok_123",
            testHsSecret,
            { verifiedClaims: { sub: "alice_operator", exp: Math.floor(Date.now() / 1000) + 3600 } }
          ),
          (err: Error) => err instanceof SubjectNotAuthorizedError
        );
      }

      // 2. Non-production IdP: resolveOperatorIdentity rejects empty, whitespace, commas when set
      process.env.NODE_ENV = "test";
      process.env.CHIEF_AUTH_MODE = "idp";
      for (const badAllowlist of ["", "   ", "\t\n", ",,,", " , , "]) {
        process.env.CHIEF_OPERATOR_SUBJECT = badAllowlist;
        assert.throws(
          () => resolveOperatorIdentity(
            { headers: {}, body: {} } as any,
            "tok_123",
            testHsSecret,
            { verifiedClaims: { sub: "alice_operator", exp: Math.floor(Date.now() / 1000) + 3600 } }
          ),
          (err: Error) => err instanceof SubjectNotAuthorizedError
        );
      }

      // 3. Production Static mode: startup & runtime fail closed on empty/whitespace/unset CHIEF_OPERATOR_SUBJECT
      process.env.NODE_ENV = "production";
      process.env.CHIEF_AUTH_MODE = "static";
      process.env.CHIEF_HMAC_SECRET = testHsSecret;
      process.env.CHIEF_AUTH_TOKEN = "prod_static_secret_token_at_least_32_chars";
      for (const badSubject of [undefined, "", "   "]) {
        if (badSubject === undefined) delete process.env.CHIEF_OPERATOR_SUBJECT;
        else process.env.CHIEF_OPERATOR_SUBJECT = badSubject;

        await assert.rejects(
          async () => buildServer({ dbPath: prodDbPath, dataDir: prodDir, workspaceRoots: [prodWs] }),
          (err: Error) => err instanceof ConfigurationError && err.message.includes("CHIEF_OPERATOR_SUBJECT")
        );
        assert.throws(
          () => resolveOperatorIdentity({ headers: {}, body: {} } as any, process.env.CHIEF_AUTH_TOKEN!, testHsSecret),
          (err: Error) => err instanceof ConfigurationError
        );
      }

      // 4. Production IdP end-to-end buildServer + server.inject runtime fail-closed check
      process.env.NODE_ENV = "production";
      process.env.CHIEF_AUTH_MODE = "idp";
      process.env.CHIEF_IDP_ALGORITHM = "HS256";
      process.env.CHIEF_IDP_ISSUER = testIssuer;
      process.env.CHIEF_IDP_AUDIENCE = testAudience;
      process.env.CHIEF_IDP_VERIFICATION_KEY = testHsSecret;
      process.env.CHIEF_OPERATOR_SUBJECT = "alice_operator";

      const prodServerInst = await buildServer({
        dbPath: prodDbPath,
        dataDir: prodDir,
        workspaceRoots: [prodWs],
        llmProvider: new MockLlmProvider(),
      });
      const rawHsKey = new Uint8Array(Buffer.from(testHsSecret, "hex"));
      const aliceJwt = await new SignJWT({ sub: "alice_operator" })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(testIssuer)
        .setAudience(testAudience)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(rawHsKey);

      // Simulate runtime mutation clearing CHIEF_OPERATOR_SUBJECT in production
      for (const runtimeBad of [undefined, "", "   ", ",,,"]) {
        if (runtimeBad === undefined) delete process.env.CHIEF_OPERATOR_SUBJECT;
        else process.env.CHIEF_OPERATOR_SUBJECT = runtimeBad;

        const res = await prodServerInst.server.inject({
          method: "GET",
          url: "/api/missions",
          headers: { authorization: `Bearer ${aliceJwt}` },
        });
        assert.strictEqual(res.statusCode, 403, `Production IdP must return 403 when CHIEF_OPERATOR_SUBJECT=${String(runtimeBad)}`);
        assert.ok(res.json().message.includes("SubjectNotAuthorized"));
      }
      await prodServerInst.server.close();
    } finally {
      fs.rmSync(prodDir, { recursive: true, force: true });
      process.env.NODE_ENV = prevNodeEnv || "test";
      if (prevAuthMode !== undefined) process.env.CHIEF_AUTH_MODE = prevAuthMode; else delete process.env.CHIEF_AUTH_MODE;
      if (prevSubject !== undefined) process.env.CHIEF_OPERATOR_SUBJECT = prevSubject; else delete process.env.CHIEF_OPERATOR_SUBJECT;
      if (prevHmac !== undefined) process.env.CHIEF_HMAC_SECRET = prevHmac; else delete process.env.CHIEF_HMAC_SECRET;
      if (prevToken !== undefined) process.env.CHIEF_AUTH_TOKEN = prevToken; else delete process.env.CHIEF_AUTH_TOKEN;
      if (prevAlg !== undefined) process.env.CHIEF_IDP_ALGORITHM = prevAlg; else delete process.env.CHIEF_IDP_ALGORITHM;
      if (prevIss !== undefined) process.env.CHIEF_IDP_ISSUER = prevIss; else delete process.env.CHIEF_IDP_ISSUER;
      if (prevAud !== undefined) process.env.CHIEF_IDP_AUDIENCE = prevAud; else delete process.env.CHIEF_IDP_AUDIENCE;
      if (prevKey !== undefined) process.env.CHIEF_IDP_VERIFICATION_KEY = prevKey; else delete process.env.CHIEF_IDP_VERIFICATION_KEY;
    }
  });

  // -----------------------------------------------------------------
  // PART 4: End-to-End IdP Mode Acceptance & Route Coverage
  // -----------------------------------------------------------------
  console.log("\n--- PART 4: End-to-End IdP Mode Acceptance Across Routes ---");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage4-e2e-"));
  const dbPath = path.join(tempDir, "chief-test.db");
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const rawSecret = crypto.randomBytes(32).toString("hex");
  const rawKey = new Uint8Array(Buffer.from(rawSecret, "hex"));

  const testVerifier = new StandardJwtVerifier({
    algorithm: "HS256",
    verificationKey: rawSecret,
    expectedIssuer: "https://auth.e2e.chief",
    expectedAudience: "chief-api",
  });

  // Set environment for IdP mode with operator allowlist constraint
  process.env.CHIEF_AUTH_MODE = "idp";
  process.env.CHIEF_OPERATOR_SUBJECT = "alice_operator,charlie_operator";
  process.env.NODE_ENV = "test";

  const serverInstance = await buildServer({
    dbPath,
    workspaceRoots: [workspaceRoot],
    idpVerifier: testVerifier,
    dataDir: tempDir,
  });

  const { server, missionManager, workspaceRegistry } = serverInstance;
  workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

  // Helper to create valid JWT
  async function createToken(sub: string, overrides: { exp?: string; iss?: string; aud?: string } = {}) {
    return new SignJWT({ sub })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(overrides.iss ?? "https://auth.e2e.chief")
      .setAudience(overrides.aud ?? "chief-api")
      .setIssuedAt()
      .setExpirationTime(overrides.exp ?? "1h")
      .sign(rawKey);
  }

  // Helper to create a mission in PLANNING state
  async function createPlanningMission(title: string): Promise<Mission> {
    return missionManager.createMissionWithPlan({
      title,
      objective: "Objective for " + title,
      summary: "Summary for " + title,
      tasks: [
        {
          id: "task_1",
          title: "Task 1",
          description: "Description 1",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Output 1",
        },
      ],
    });
  }

  await runTest("Architecture Test 1: Simultaneous IdP mode and operator allowlist enforcement", async () => {
    const mission = await createPlanningMission("Allowlist Test Mission");
    const aliceToken = await createToken("alice_operator");
    const bobToken = await createToken("bob_operator");

    // 1. Bob is a valid IdP user, but not in CHIEF_OPERATOR_SUBJECT allowlist -> HTTP 403
    const bobRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: {
        authorization: `Bearer ${bobToken}`,
        "content-type": "application/json",
      },
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(bobRes.statusCode, 403, "Unlisted IdP operator must be rejected with HTTP 403");
    assert.ok(bobRes.json().message.includes("SubjectNotAuthorized"));

    // 2. Alice is in allowlist -> HTTP 200, actor is immutably idp:alice_operator
    const aliceRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: {
        authorization: `Bearer ${aliceToken}`,
        "content-type": "application/json",
      },
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(aliceRes.statusCode, 200, "Authorized operator in allowlist must succeed with HTTP 200");
    const approvedMission = aliceRes.json();
    assert.strictEqual(approvedMission.approvedBy, "idp:alice_operator");

    // Check database row
    const dbMission = await missionManager.getMission(mission.id);
    assert.strictEqual(dbMission?.approvedBy, "idp:alice_operator");

    // 3. Runtime fail-closed check: if CHIEF_OPERATOR_SUBJECT is empty/whitespace/commas, all requests fail closed with HTTP 403
    process.env.CHIEF_OPERATOR_SUBJECT = ",,,";
    const failClosedRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: {
        authorization: `Bearer ${aliceToken}`,
        "content-type": "application/json",
      },
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(failClosedRes.statusCode, 403, "Empty commas allowlist must fail closed with HTTP 403");
    assert.ok(failClosedRes.json().message.includes("SubjectNotAuthorized"));

    // Empty string allowlist fails closed
    process.env.CHIEF_OPERATOR_SUBJECT = "";
    const emptyRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: {
        authorization: `Bearer ${aliceToken}`,
        "content-type": "application/json",
      },
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(emptyRes.statusCode, 403, "Empty string allowlist must fail closed with HTTP 403");

    // Whitespace only allowlist fails closed
    process.env.CHIEF_OPERATOR_SUBJECT = "   ";
    const wsRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: {
        authorization: `Bearer ${aliceToken}`,
        "content-type": "application/json",
      },
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(wsRes.statusCode, 403, "Whitespace allowlist must fail closed with HTTP 403");

    // Restore allowlist
    process.env.CHIEF_OPERATOR_SUBJECT = "alice_operator,charlie_operator";
  });

  await runTest("Architecture Test 2: Bounded subject format validation rejects malformed sub with HTTP 401", async () => {
    const mission = await createPlanningMission("Subject Format Test");

    // Malformed subject with newline
    const badSubToken = await createToken("alice\nmalicious");
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: {
        authorization: `Bearer ${badSubToken}`,
        "content-type": "application/json",
      },
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(res.statusCode, 401, "Malformed sub must be rejected with HTTP 401");
    assert.ok(res.json().message.includes("InvalidSubject"));
  });

  await runTest("Caller identity spoofing headers and body fields are rejected across all protected routes", async () => {
    const mission = await createPlanningMission("Spoofing Test Mission");
    const aliceToken = await createToken("alice_operator");

    const protectedEndpoints = [
      { method: "POST", url: `/api/missions/${mission.id}/approve`, payload: { workspaceRoot, executionScope: "read_only" } },
      { method: "POST", url: `/api/missions/${mission.id}/execute`, payload: { workspaceRoot } },
      { method: "POST", url: `/api/missions/${mission.id}/cancel`, payload: {} },
      { method: "POST", url: `/api/tasks/task_1/retry`, payload: { confirmed: true } },
      { method: "POST", url: `/api/approvals/appr_123/respond`, payload: { decision: "APPROVED" } },
    ];

    for (const ep of protectedEndpoints) {
      // 1. Spoofed header X-Chief-Operator
      const hRes1 = await server.inject({
        method: ep.method as any,
        url: ep.url,
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "x-chief-operator": "fake_admin",
          "content-type": "application/json",
        },
        payload: ep.payload,
      });
      assert.strictEqual(hRes1.statusCode, 400, `${ep.url} must reject X-Chief-Operator header`);
      assert.ok(hRes1.json().message.includes("Caller-supplied identity headers"));

      // 2. Spoofed header X-User-Id
      const hRes2 = await server.inject({
        method: ep.method as any,
        url: ep.url,
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "x-user-id": "fake_user",
          "content-type": "application/json",
        },
        payload: ep.payload,
      });
      assert.strictEqual(hRes2.statusCode, 400, `${ep.url} must reject X-User-Id header`);

      // 3. Spoofed body field approvedBy
      const bRes1 = await server.inject({
        method: ep.method as any,
        url: ep.url,
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        payload: { ...ep.payload, approvedBy: "forged_actor" },
      });
      assert.strictEqual(bRes1.statusCode, 400, `${ep.url} must reject approvedBy body field`);

      // 4. Spoofed body field approved_by
      const bRes2 = await server.inject({
        method: ep.method as any,
        url: ep.url,
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        payload: { ...ep.payload, approved_by: "forged_actor" },
      });
      assert.strictEqual(bRes2.statusCode, 400, `${ep.url} must reject approved_by body field`);
    }
  });

  await runTest("End-to-End identity propagation and allowlist enforcement across all 5 protected routes", async () => {
    const mission = await createPlanningMission("Identity Propagation Mission");
    const aliceToken = await createToken("alice_operator");
    const bobToken = await createToken("bob_operator");

    // Approve route allowlist check
    const apprRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
      payload: { workspaceRoot, executionScope: "full_execution" },
    });
    assert.strictEqual(apprRes.statusCode, 200);

    // Execute route allowlist check: Bob fails with 403
    const execBob = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      payload: { workspaceRoot },
    });
    assert.strictEqual(execBob.statusCode, 403);

    // Cancel route allowlist check: Bob fails with 403
    const cancelBob = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/cancel`,
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      payload: {},
    });
    assert.strictEqual(cancelBob.statusCode, 403);

    // Retry route allowlist check: Bob fails with 403
    const retryBob = await server.inject({
      method: "POST",
      url: `/api/tasks/task_1/retry`,
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      payload: { confirmed: true },
    });
    assert.strictEqual(retryBob.statusCode, 403);

    // Approvals route allowlist check: Bob fails with 403
    const approvalBob = await server.inject({
      method: "POST",
      url: `/api/approvals/appr_123/respond`,
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      payload: { decision: "APPROVED" },
    });
    assert.strictEqual(approvalBob.statusCode, 403);
  });

  await runTest("GET /api/auth/token returns explicit disabled status in IdP mode instead of empty token", async () => {
    const tokenRes = await server.inject({
      method: "GET",
      url: "/api/auth/token",
      headers: { origin: "http://localhost:5173" },
    });
    assert.strictEqual(tokenRes.statusCode, 200);
    const body = tokenRes.json();
    assert.strictEqual(body.authMode, "idp");
    assert.strictEqual(body.tokenBootstrapAvailable, false);
    assert.strictEqual("token" in body, false, "IdP mode must not return an empty token field");
  });

  await runTest("Standalone missionRoutes /approve enforces static-token authorization parity", async () => {
    const prevAuthMode = process.env.CHIEF_AUTH_MODE;
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.CHIEF_AUTH_MODE;
    process.env.NODE_ENV = "test";

    const standaloneServer = Fastify();
    const expectedStaticToken = "standalone-static-token-at-least-32-chars";
    const standaloneHmac = crypto.randomBytes(32).toString("hex");
    await standaloneServer.register(missionRoutes, {
      missionManager,
      workspaceRegistry,
      authToken: expectedStaticToken,
      hmacSecret: standaloneHmac,
    });

    const mission = await createPlanningMission("Standalone Approve Auth Test");

    try {
      // 1. Missing auth header must fail with HTTP 401 (must not fall back to options.authToken)
      const missingAuthRes = await standaloneServer.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/approve`,
        headers: { "content-type": "application/json" },
        payload: { workspaceRoot, executionScope: "read_only" },
      });
      assert.strictEqual(missingAuthRes.statusCode, 401, "Missing auth header on standalone /approve must return 401");

      // 2. Wrong static token must fail with HTTP 401
      const wrongAuthRes = await standaloneServer.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/approve`,
        headers: { "x-chief-auth": "wrong-token-value", "content-type": "application/json" },
        payload: { workspaceRoot, executionScope: "read_only" },
      });
      assert.strictEqual(wrongAuthRes.statusCode, 401, "Wrong static token on standalone /approve must return 401");

      // 3. Valid static token succeeds with HTTP 200
      const validAuthRes = await standaloneServer.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/approve`,
        headers: { "x-chief-auth": expectedStaticToken, "content-type": "application/json" },
        payload: { workspaceRoot, executionScope: "read_only" },
      });
      assert.strictEqual(validAuthRes.statusCode, 200, "Valid static token on standalone /approve must return 200");
    } finally {
      await standaloneServer.close();
      if (prevAuthMode !== undefined) process.env.CHIEF_AUTH_MODE = prevAuthMode; else delete process.env.CHIEF_AUTH_MODE;
      process.env.NODE_ENV = prevNodeEnv || "test";
    }
  });

  await runTest("Isolated dataDir prevents buildServer from writing to real or cwd data paths", async () => {
    const prevAuthMode = process.env.CHIEF_AUTH_MODE;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCwd = process.cwd();
    delete process.env.CHIEF_AUTH_MODE;
    process.env.NODE_ENV = "test";

    const thisFileDir = path.dirname(fileURLToPath(import.meta.url));
    const realDataDir = path.resolve(thisFileDir, "../data");
    const trackedRealFiles = [".chief_auth_token", ".chief_hmac_secret", "chief.db"].map((name) => {
      const fullPath = path.join(realDataDir, name);
      if (!fs.existsSync(fullPath)) return { fullPath, exists: false, mtimeMs: 0, size: 0 };
      const st = fs.statSync(fullPath);
      return { fullPath, exists: true, mtimeMs: st.mtimeMs, size: st.size };
    });

    const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chief-data-isolation-"));
    const fakeCwd = path.join(isoRoot, "fake-cwd");
    const isolatedDataDir = path.join(isoRoot, "isolated-data");
    const isolatedDbPath = path.join(isolatedDataDir, "isolated.db");
    fs.mkdirSync(fakeCwd, { recursive: true });

    let isoServer: Awaited<ReturnType<typeof buildServer>> | null = null;
    try {
      process.chdir(fakeCwd);
      isoServer = await buildServer({
        dbPath: isolatedDbPath,
        dataDir: isolatedDataDir,
        workspaceRoots: [fakeCwd],
        llmProvider: new MockLlmProvider(),
      });

      assert.strictEqual(
        fs.existsSync(path.join(fakeCwd, "data")),
        false,
        "buildServer with dataDir must not create cwd/data"
      );
      assert.strictEqual(
        fs.existsSync(path.join(isolatedDataDir, ".chief_auth_token")),
        true,
        "Isolated dataDir must contain test .chief_auth_token"
      );
      assert.strictEqual(
        fs.existsSync(path.join(isolatedDataDir, ".chief_hmac_secret")),
        true,
        "Isolated dataDir must contain test .chief_hmac_secret"
      );

      for (const before of trackedRealFiles) {
        if (!before.exists) {
          assert.strictEqual(fs.existsSync(before.fullPath), false);
        } else {
          const after = fs.statSync(before.fullPath);
          assert.strictEqual(after.mtimeMs, before.mtimeMs, `Real file mtime changed: ${before.fullPath}`);
          assert.strictEqual(after.size, before.size, `Real file size changed: ${before.fullPath}`);
        }
      }
    } finally {
      process.chdir(prevCwd);
      if (isoServer) {
        await isoServer.server.close();
      }
      fs.rmSync(isoRoot, { recursive: true, force: true });
      if (prevAuthMode !== undefined) process.env.CHIEF_AUTH_MODE = prevAuthMode;
      else delete process.env.CHIEF_AUTH_MODE;
      process.env.NODE_ENV = prevNodeEnv || "test";
    }
  });

  await runTest("GET /api/missions/:id/dag returns live planHash accepted by approve expectedPlanHash", async () => {
    const aliceToken = await createToken("alice_operator");
    const mission = await createPlanningMission("DAG PlanHash Roundtrip Mission");

    const beforeMission = await missionManager.getMission(mission.id);
    assert.strictEqual(beforeMission?.planHash, undefined, "Pre-approval mission.planHash must stay unset");
    assert.strictEqual(beforeMission?.approvedAt, undefined, "Pre-approval mission.approvedAt must stay unset");

    const dagRes = await server.inject({
      method: "GET",
      url: `/api/missions/${mission.id}/dag`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    assert.strictEqual(dagRes.statusCode, 200);
    const dagBody = dagRes.json();
    assert.ok(typeof dagBody.planHash === "string" && /^[0-9a-f]{64}$/.test(dagBody.planHash));

    // Stale expectedPlanHash must fail with HTTP 400
    const staleApproveRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
      payload: {
        workspaceRoot,
        executionScope: "read_only",
        expectedPlanHash: "0".repeat(64),
      },
    });
    assert.strictEqual(staleApproveRes.statusCode, 400);
    assert.ok(staleApproveRes.json().message.includes("Plan hash mismatch"));

    // Matching dagBody.planHash succeeds with HTTP 200
    const approveRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
      payload: {
        workspaceRoot,
        executionScope: "read_only",
        expectedPlanHash: dagBody.planHash,
      },
    });
    assert.strictEqual(approveRes.statusCode, 200);
    const approvedMission = approveRes.json();
    assert.strictEqual(approvedMission.planHash, dagBody.planHash);
    assert.strictEqual(approvedMission.approvedBy, "idp:alice_operator");
  });

  await server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log(`\n=======================================================`);
  console.log(`  PHASE 4.4 STAGE 4 TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log(`=======================================================\n`);
}

runPhase44Stage4Tests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
