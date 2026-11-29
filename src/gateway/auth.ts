// Gateway-mode caller identity: the LiteLLM-signed JWT and the shared gateway secret.

import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { canonicalEmail, stripSpaces } from "../config.js";

/** Allowed clock skew for `exp` and `nbf`, in seconds. */
export const CLOCK_TOLERANCE_SECONDS = 60;

/**
 * Any caller-authentication failure. The message is generic on purpose (it goes to the client);
 * `reason` is a short, token-free hint for debug logs. `signedWithoutEmail` is true only when the
 * token passed every check (signature, alg, iss, aud, exp/nbf, kid) and merely lacks an email:
 * such a caller is authentic but has no identity to scope data to. A malformed email is a plain
 * rejection.
 */
export class AuthError extends Error {
  override readonly name = "AuthError";
  readonly reason: string;
  readonly signedWithoutEmail: boolean;

  constructor(reason: string, options: { signedWithoutEmail?: boolean } = {}) {
    super("unauthorized");
    this.reason = reason;
    this.signedWithoutEmail = options.signedWithoutEmail ?? false;
  }
}

export interface CallerVerifierOptions {
  readonly jwksUrl: string;
  readonly issuer: string;
  readonly audience: string;
}

/** Verifies an `Authorization` header value and resolves to the caller (canonical email). */
export type CallerVerifier = (authorization: string | string[] | undefined) => Promise<string>;

const BEARER_RE = /^Bearer +(\S+)$/i;

/**
 * Builds a verifier backed by a remote JWKS (cached by jose, refetched on an unknown `kid` with
 * its default cooldown). Only RS256 is accepted; `iss`, `aud` and `exp` are required.
 */
export function createCallerVerifier(options: CallerVerifierOptions): CallerVerifier {
  const jwks = createRemoteJWKSet(new URL(options.jwksUrl));

  // jose tries every candidate key when a token without `kid` matches several keys; an
  // ambiguous key choice is refused instead.
  const getKey: JWTVerifyGetKey = async (header, token) => {
    try {
      return await jwks(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSMultipleMatchingKeys) throw new AuthError("ambiguous key");
      throw error;
    }
  };

  return async (authorization) => {
    if (typeof authorization !== "string") throw new AuthError("missing authorization");
    const token = BEARER_RE.exec(authorization.trim())?.[1];
    if (!token) throw new AuthError("not a bearer token");

    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(token, getKey, {
        algorithms: ["RS256"],
        issuer: options.issuer,
        audience: options.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ["exp"],
      }));
    } catch (error) {
      if (error instanceof AuthError) throw error;
      const code = (error as { code?: unknown }).code;
      throw new AuthError(typeof code === "string" ? code : "verification failed");
    }

    const raw = typeof payload.email === "string" ? stripSpaces(payload.email) : "";
    if (!raw) throw new AuthError("no email claim", { signedWithoutEmail: true });
    // Validated, not repaired: a claim that only looks like an address (other whitespace, an
    // invisible character, a compatibility or decomposed letter) is refused, never folded.
    const email = canonicalEmail(raw);
    if (!email) throw new AuthError("malformed email claim");
    return email;
  };
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/**
 * Constant-time check of the `X-MeetingInsights-Gateway-Secret` header. Digests are compared,
 * so there is no length branch. A missing, empty or array-valued (duplicated) header fails;
 * Node joins a duplicated header into "a, b", which never equals the secret either.
 */
export function checkGatewaySecret(
  expected: string,
  provided: string | string[] | undefined,
): boolean {
  if (typeof provided !== "string" || provided === "" || expected === "") return false;
  return timingSafeEqual(digest(expected), digest(provided));
}
