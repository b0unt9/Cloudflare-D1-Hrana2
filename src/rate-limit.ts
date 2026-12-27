import type { Env } from "./env";
import { HranaError } from "./errors";

/** Address of requests that did not pass through Cloudflare, such as in local development. */
const LOCAL_ADDRESS = "127.0.0.1";

/** Only an explicit "off" disables the limit, so that a typing error cannot do it unnoticed. */
function isEnabled(flag: string | undefined): boolean {
  // Wrangler also accepts JSON booleans as variables, which would not have string methods.
  return !["false", "0", "off"].includes(`${flag ?? ""}`.trim().toLowerCase());
}

/**
 * Counts a request against the limit of its client address.
 *
 * @param req - Incoming request. Cloudflare sets its `CF-Connecting-IP` header.
 * @param env - Rate limiter and its switch. A missing binding disables the limit.
 * @throws {@link HranaError} `RATE_LIMITED` if the limit is exceeded.
 */
export async function enforceRateLimit(
  req: Request,
  env: Pick<Env, "HTTP_IP_RATE_LIMITER" | "HTTP_IP_RATE_LIMIT_ENABLED">,
): Promise<void> {
  const limiter = env.HTTP_IP_RATE_LIMITER;
  if (limiter === undefined || !isEnabled(env.HTTP_IP_RATE_LIMIT_ENABLED)) return;
  const key = normalizeAddress(req.headers.get("CF-Connecting-IP") || LOCAL_ADDRESS);
  const { success } = await limiter.limit({ key });
  if (!success) throw new HranaError("RATE_LIMITED", "Too many requests, try again later");
}

/**
 * Reduces an IP address to the part that identifies a client.
 *
 * Providers assign at least a `/64` network to every IPv6 customer. Counting single addresses would
 * let a client evade the limit by using a new address for every request.
 *
 * @param address - IPv4 or IPv6 address in any notation.
 * @returns The complete IPv4 address, also if it is mapped to IPv6, or the `/64` prefix of an IPv6
 * address.
 * @example
 * ```ts
 * normalizeAddress("::ffff:192.0.2.1"); // "192.0.2.1"
 * normalizeAddress("2001:DB8:1234:5678::1"); // "2001:0db8:1234:5678::/64"
 * ```
 */
export function normalizeAddress(address: string): string {
  const text = address.trim().toLowerCase();
  if (!text.includes(":")) return text;
  // The URL parser validates the address and converts it to hexadecimal groups.
  const hostname = URL.parse(`http://[${text}]`)?.hostname;
  if (hostname === undefined) return text;

  const [head = [], tail = []] = hostname
    .slice(1, -1)
    .split("::")
    .map((part) => part.split(":").filter((group) => group !== ""));
  const zeros = Array.from({ length: 8 - head.length - tail.length }, () => "0");
  const groups = [...head, ...zeros, ...tail].map((group) => group.padStart(4, "0"));
  const prefix = groups.slice(0, 4).join(":");
  if (prefix === "0000:0000:0000:0000" && groups[4] === "0000" && groups[5] === "ffff") {
    const bytes = groups.slice(6).flatMap((group) => [group.slice(0, 2), group.slice(2)]);
    return bytes.map((byte) => Number.parseInt(byte, 16)).join(".");
  }
  return `${prefix}::/64`;
}
