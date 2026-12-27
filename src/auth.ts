import type { Env } from "./env";
import { HranaError } from "./errors";

/** Minimum length of `AUTH_TOKEN`, which rules out secrets that can be guessed. */
export const MIN_AUTH_TOKEN_BYTES = 32;

const encoder = new TextEncoder();

/**
 * Verifies that a request carries the configured token.
 *
 * Must be called before the request body is read, so that clients without the token cannot make the
 * Worker buffer a large body or query D1.
 *
 * @param req - Request with an `Authorization: Bearer <token>` header.
 * @param env - Binding that holds the expected token.
 * @throws {@link HranaError} `AUTH_MISCONFIGURED` if `AUTH_TOKEN` is missing or shorter than
 * {@link MIN_AUTH_TOKEN_BYTES}, or `AUTH_INVALID` if the header is missing, malformed, or contains
 * another token.
 */
export async function authenticate(req: Request, env: Pick<Env, "AUTH_TOKEN">): Promise<void> {
  const expected = encoder.encode(env.AUTH_TOKEN ?? "");
  if (expected.byteLength < MIN_AUTH_TOKEN_BYTES) {
    throw new HranaError("AUTH_MISCONFIGURED", "The server has no valid AUTH_TOKEN");
  }
  const token = /^Bearer (\S+)$/i.exec(req.headers.get("Authorization") ?? "")?.[1];
  if (token === undefined) {
    throw new HranaError("AUTH_INVALID", "The Authorization header is missing or malformed");
  }

  // timingSafeEqual() only accepts inputs of equal length. Comparing digests instead of the tokens
  // satisfies that without an early return, which would reveal the length of the secret.
  const [actualHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
    crypto.subtle.digest("SHA-256", expected),
  ]);
  if (!crypto.subtle.timingSafeEqual(actualHash, expectedHash)) {
    throw new HranaError("AUTH_INVALID", "The auth token is wrong");
  }
}
