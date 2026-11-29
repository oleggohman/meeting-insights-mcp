import { createHmac, createPublicKey, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuthError, checkGatewaySecret, createCallerVerifier } from "../../src/gateway/auth.js";

const ISSUER = "https://litellm.example.com";
const AUDIENCE = "meeting-insights";
const EMAIL = "Alice.Example@Example.com";
const SECRET = "s".repeat(40);

interface KeyPair {
  kid: string;
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  publicJwk: JWK;
}

async function makeKey(kid: string): Promise<KeyPair> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, publicJwk };
}

let keyA: KeyPair;
let keyB: KeyPair;
let foreign: KeyPair;

beforeAll(async () => {
  [keyA, keyB, foreign] = await Promise.all([makeKey("kid-a"), makeKey("kid-b"), makeKey("kid-a")]);
});

// In-process JWKS server on 127.0.0.1; the only network the tests touch.
let server: Server | undefined;
let jwksKeys: JWK[] = [];
let jwksFetches = 0;

async function startJwks(): Promise<string> {
  server = createServer((req, res) => {
    jwksFetches += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: jwksKeys }));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/.well-known/jwks.json`;
}

async function stopJwks(): Promise<void> {
  if (!server) return;
  const s = server;
  server = undefined;
  s.closeAllConnections();
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

beforeEach(() => {
  jwksKeys = [];
  jwksFetches = 0;
});

afterEach(async () => {
  await stopJwks();
});

const nowSec = () => Math.floor(Date.now() / 1000);

interface SignOptions {
  key?: KeyPair;
  kid?: string | null;
  claims?: JWTPayload;
  issuer?: string;
  audience?: string;
  exp?: number | null;
}

async function sign(opts: SignOptions = {}): Promise<string> {
  const key = opts.key ?? keyA;
  const header: { alg: string; kid?: string } = { alg: "RS256" };
  const kid = opts.kid === undefined ? key.kid : opts.kid;
  if (kid !== null) header.kid = kid;
  const jwt = new SignJWT({ email: EMAIL, scope: "mcp", ...opts.claims })
    .setProtectedHeader(header)
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setSubject("user-1")
    .setIssuedAt();
  const exp = opts.exp === undefined ? nowSec() + 300 : opts.exp;
  if (exp !== null) jwt.setExpirationTime(exp);
  return jwt.sign(key.privateKey);
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function payload(extra: JWTPayload = {}): JWTPayload {
  return { iss: ISSUER, aud: AUDIENCE, sub: "user-1", email: EMAIL, exp: nowSec() + 300, ...extra };
}

async function verifier() {
  jwksKeys = [keyA.publicJwk];
  const jwksUrl = await startJwks();
  return createCallerVerifier({ jwksUrl, issuer: ISSUER, audience: AUDIENCE });
}

/** Every rejection is an AuthError; only a valid token without an email is `signedWithoutEmail`. */
async function expectAuthError(
  promise: Promise<unknown>,
  signedWithoutEmail = false,
): Promise<AuthError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AuthError);
  expect((error as AuthError).signedWithoutEmail).toBe(signedWithoutEmail);
  return error as AuthError;
}

describe("createCallerVerifier", () => {
  it("returns the trimmed, lower-cased email of a valid token", async () => {
    const verify = await verifier();
    const token = await sign({ claims: { email: `  ${EMAIL} ` } });
    await expect(verify(`Bearer ${token}`)).resolves.toBe("alice.example@example.com");
  });

  it("accepts the Bearer scheme case-insensitively", async () => {
    const verify = await verifier();
    await expect(verify(`bearer ${await sign()}`)).resolves.toBe("alice.example@example.com");
  });

  it("caches the JWKS across verifications", async () => {
    const verify = await verifier();
    await verify(`Bearer ${await sign()}`);
    await verify(`Bearer ${await sign()}`);
    expect(jwksFetches).toBe(1);
  });

  it("accepts a token without kid when the JWKS has a single key", async () => {
    const verify = await verifier();
    await expect(verify(`Bearer ${await sign({ kid: null })}`)).resolves.toBe(
      "alice.example@example.com",
    );
  });

  it("gives a generic message that does not echo the token", async () => {
    const verify = await verifier();
    const token = await sign({ issuer: "https://other.example.com" });
    const error = await expectAuthError(verify(`Bearer ${token}`));
    expect(error.message).not.toContain(token);
    expect(error.message).not.toContain("example");
  });

  describe("rejects with AuthError", () => {
    it("wrong signature (same kid, different key)", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ key: foreign })}`));
    });

    it("tampered payload", async () => {
      const verify = await verifier();
      const [h, , s] = (await sign()).split(".");
      const forged = `${h}.${b64(payload({ email: "mallory@example.com" }))}.${s}`;
      await expectAuthError(verify(`Bearer ${forged}`));
    });

    it("wrong issuer", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ issuer: "https://evil.example.com" })}`));
    });

    it("wrong audience", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ audience: "other-server" })}`));
    });

    it("expired beyond the 60 s tolerance", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ exp: nowSec() - 120 })}`));
    });

    it("no exp claim", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ exp: null })}`));
    });

    it("nbf more than 60 s in the future", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ claims: { nbf: nowSec() + 120 } })}`));
    });

    it("alg none", async () => {
      const verify = await verifier();
      const token = `${b64({ alg: "none", kid: keyA.kid })}.${b64(payload())}.`;
      await expectAuthError(verify(`Bearer ${token}`));
    });

    it("HS256 signed with the public key as the HMAC secret", async () => {
      const verify = await verifier();
      const publicKey: KeyObject = createPublicKey({ key: keyA.publicJwk, format: "jwk" });
      const pem = publicKey.export({ type: "spki", format: "pem" });
      const signingInput = `${b64({ alg: "HS256", kid: keyA.kid })}.${b64(payload())}`;
      const signature = createHmac("sha256", pem).update(signingInput).digest("base64url");
      const error = await expectAuthError(verify(`Bearer ${signingInput}.${signature}`));
      // Refused by the algorithm allow-list, before any key is tried.
      expect(error.reason).toBe("ERR_JOSE_ALG_NOT_ALLOWED");
    });

    it.each(["RS512", "PS256"])(
      "%s, validly signed with a key the JWKS publishes for that algorithm",
      async (alg) => {
        const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
        const kid = `kid-${alg}`;
        jwksKeys = [keyA.publicJwk, { ...(await exportJWK(publicKey)), kid, alg, use: "sig" }];
        const jwksUrl = await startJwks();
        const verify = createCallerVerifier({ jwksUrl, issuer: ISSUER, audience: AUDIENCE });
        const token = await new SignJWT(payload())
          .setProtectedHeader({ alg, kid })
          .sign(privateKey);
        const error = await expectAuthError(verify(`Bearer ${token}`));
        expect(error.reason).toBe("ERR_JOSE_ALG_NOT_ALLOWED");
      },
    );

    it("unknown kid", async () => {
      const verify = await verifier();
      await expectAuthError(verify(`Bearer ${await sign({ key: keyB })}`));
    });

    it("no kid while the JWKS has several keys", async () => {
      jwksKeys = [keyA.publicJwk, keyB.publicJwk];
      const jwksUrl = await startJwks();
      const verify = createCallerVerifier({ jwksUrl, issuer: ISSUER, audience: AUDIENCE });
      // Signed by the first key, so trying each candidate would succeed: ambiguity must fail.
      const error = await expectAuthError(verify(`Bearer ${await sign({ kid: null })}`));
      expect(error.reason).toBe("ambiguous key");
    });

    it.each([
      ["missing", undefined],
      ["empty", ""],
      ["whitespace-only", "   "],
      ["a number", 42],
      ["an array", ["alice@example.com"]],
    ])("email claim %s", async (_label, email) => {
      const verify = await verifier();
      const claims: JWTPayload = email === undefined ? {} : { email };
      const token =
        email === undefined
          ? await new SignJWT({ scope: "mcp" })
              .setProtectedHeader({ alg: "RS256", kid: keyA.kid })
              .setIssuer(ISSUER)
              .setAudience(AUDIENCE)
              .setExpirationTime(nowSec() + 300)
              .sign(keyA.privateKey)
          : await sign({ claims });
      const error = await expectAuthError(verify(`Bearer ${token}`), true);
      expect(error.reason).toBe("no email claim");
      expect(error.message).toBe("unauthorized");
    });

    // A claim that only looks like an address is refused, never folded onto that address.
    it.each([
      ["Kelvin sign", "mi\u212Ae@example.com"],
      ["trailing zero width no-break space", "mike@example.com\uFEFF"],
      ["leading no-break space", "\u00A0mike@example.com"],
      ["trailing line separator", "mike@example.com\u2028"],
      ["trailing newline", "mike@example.com\n"],
      ["leading tab", "\tmike@example.com"],
      ["variation selector (U+FE0F)", "mike\uFE0F@example.com"],
      ["whitespace other than spaces only", "\t\n"],
      ["decomposed (NFD) letter", "jo\u0308rg@example.com"],
      ["no @", "mike"],
      ["two @", "mike@example.com@example.com"],
    ])("malformed email claim: %s", async (_label, email) => {
      const verify = await verifier();
      const error = await expectAuthError(verify(`Bearer ${await sign({ claims: { email } })}`));
      expect(error.reason).toBe("malformed email claim");
      expect(error.message).toBe("unauthorized");
    });

    it("refuses a claim with a long interior run of spaces without super-linear work", async () => {
      const verify = await verifier();
      const email = "a" + " ".repeat(200_000) + "b@example.com";
      const token = await sign({ claims: { email } });
      const started = performance.now();
      const error = await expectAuthError(verify(`Bearer ${token}`));
      expect(error.reason).toBe("malformed email claim");
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("keeps a non-ASCII letter as written (only A-Z is folded)", async () => {
      const verify = await verifier();
      const token = await sign({ claims: { email: "J\u00D6RG@Example.com" } });
      await expect(verify(`Bearer ${token}`)).resolves.toBe("j\u00D6rg@example.com");
    });

    // Thunks: the key pairs only exist once beforeAll has run.
    it.each<[string, () => SignOptions]>([
      ["expired", () => ({ exp: nowSec() - 120 })],
      ["wrong audience", () => ({ audience: "other-server" })],
      ["wrong issuer", () => ({ issuer: "https://evil.example.com" })],
      ["bad signature", () => ({ key: foreign })],
      ["unknown kid", () => ({ key: keyB })],
      ["no exp", () => ({ exp: null })],
    ])("no email claim and %s is a plain rejection", async (_label, opts) => {
      const verify = await verifier();
      const token = await sign({ ...opts(), claims: { email: undefined } });
      const error = await expectAuthError(verify(`Bearer ${token}`));
      expect(error.reason).not.toBe("no email claim");
    });

    it("alg none without an email claim is a plain rejection", async () => {
      const verify = await verifier();
      const token = `${b64({ alg: "none", kid: keyA.kid })}.${b64(payload({ email: undefined }))}.`;
      await expectAuthError(verify(`Bearer ${token}`));
    });

    it("malformed token", async () => {
      const verify = await verifier();
      await expectAuthError(verify("Bearer not.a.jwt"));
      await expectAuthError(verify("Bearer garbage"));
    });

    it.each([
      ["missing header", undefined],
      ["empty header", ""],
      ["no Bearer prefix", "TOKEN"],
      ["Basic scheme", "Basic dXNlcjpwYXNz"],
      ["Bearer without a token", "Bearer "],
    ])("%s", async (_label, header) => {
      const verify = await verifier();
      const value = header === "TOKEN" ? await sign() : header;
      await expectAuthError(verify(value));
    });

    it("array-valued Authorization header", async () => {
      const verify = await verifier();
      const token = `Bearer ${await sign()}`;
      await expectAuthError(verify([token, token]));
    });

    it("unreachable JWKS", async () => {
      const jwksUrl = await startJwks();
      await stopJwks();
      const verify = createCallerVerifier({ jwksUrl, issuer: ISSUER, audience: AUDIENCE });
      await expectAuthError(verify(`Bearer ${await sign()}`));
    });
  });
});

describe("checkGatewaySecret", () => {
  it("accepts the matching secret", () => {
    expect(checkGatewaySecret(SECRET, SECRET)).toBe(true);
  });

  it.each([
    ["mismatch, same length", "t".repeat(40)],
    ["different length", `${SECRET}x`],
    ["prefix", SECRET.slice(0, 32)],
    ["missing", undefined],
    ["empty", ""],
    ["array-valued", [SECRET]],
    ["duplicated (array)", [SECRET, SECRET]],
    ["duplicated (joined by Node)", `${SECRET}, ${SECRET}`],
  ])("rejects %s", (_label, provided) => {
    expect(checkGatewaySecret(SECRET, provided)).toBe(false);
  });

  it("rejects everything when the expected secret is empty", () => {
    expect(checkGatewaySecret("", "")).toBe(false);
  });
});
