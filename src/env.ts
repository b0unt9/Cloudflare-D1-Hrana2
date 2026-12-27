/** Bindings, variables and secrets of the Worker, as declared in `wrangler.jsonc`. */
export interface Env {
  /** The D1 database that the server exposes. */
  readonly DB: D1Database;
  /**
   * Secret that clients send as a Bearer token. Must be at least 32 bytes long. The server rejects
   * every pipeline request while it is missing.
   */
  readonly AUTH_TOKEN?: string;
  /** Limits requests by client address. Without this binding, the limit is not enforced. */
  readonly HTTP_IP_RATE_LIMITER?: RateLimit;
  /** Switch for {@link HTTP_IP_RATE_LIMITER}, which is on unless set to "false", "0" or "off". */
  readonly HTTP_IP_RATE_LIMIT_ENABLED?: string;
}
