import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { normalizeAddress } from "../../src/rate-limit";
import { createRateLimiter } from "../support/rate-limit";
import { expectError, onlyBindings, send } from "../support/requests";

describe("normalizeAddress", () => {
  it.each([
    ["192.0.2.1", "192.0.2.1"],
    [" 192.0.2.1 ", "192.0.2.1"],
    ["::ffff:192.0.2.1", "192.0.2.1"],
    ["::FFFF:192.0.2.255", "192.0.2.255"],
    ["::ffff:c000:201", "192.0.2.1"],
    ["0:0:0:0:0:ffff:192.0.2.1", "192.0.2.1"],
    ["2001:DB8:1234:5678::1", "2001:0db8:1234:5678::/64"],
    ["2001:db8:1234:5678:ffff:ffff:ffff:ffff", "2001:0db8:1234:5678::/64"],
    ["2001:db8::1", "2001:0db8:0000:0000::/64"],
    ["2001:db8:0:1::", "2001:0db8:0000:0001::/64"],
    ["::1", "0000:0000:0000:0000::/64"],
    ["::", "0000:0000:0000:0000::/64"],
    ["fe80::1", "fe80:0000:0000:0000::/64"],
    ["not:an:address", "not:an:address"],
  ])("reduces %j to %j", (address, key) => {
    expect(normalizeAddress(address)).toBe(key);
  });
});

describe("the limit per client address", () => {
  const probe = (address: string | null, bindings: Env) =>
    send("/v2", { headers: address === null ? {} : { "CF-Connecting-IP": address } }, bindings);

  it("rejects requests above the limit before authentication and D1", async () => {
    const limiter = createRateLimiter(1);
    // Any use of AUTH_TOKEN or DB would throw.
    const bindings = onlyBindings({
      HTTP_IP_RATE_LIMITER: limiter,
      HTTP_IP_RATE_LIMIT_ENABLED: "true",
    });
    expect((await probe("192.0.2.1", bindings)).status).toBe(200);
    await expectError(await probe("192.0.2.1", bindings), 429, "RATE_LIMITED");
    const init = { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.1" }, body: "{" };
    await expectError(await send("/v2/pipeline", init, bindings), 429, "RATE_LIMITED");
    // The limit also comes before the check of the method.
    await expectError(
      await send("/v2/pipeline", { ...init, method: "PUT" }, bindings),
      429,
      "RATE_LIMITED",
    );
    expect((await probe("192.0.2.2", bindings)).status).toBe(200);
  });

  it("counts all addresses of an IPv6 network as one client", async () => {
    const limiter = createRateLimiter(2);
    const bindings = { ...env, HTTP_IP_RATE_LIMITER: limiter };
    const statuses = [];
    for (const host of ["::1", "::2", ":a:b:c:d"]) {
      statuses.push((await probe(`2001:db8:1:2${host}`, bindings)).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
    expect((await probe("2001:db8:1:3::1", bindings)).status).toBe(200);
    expect([...limiter.calls.keys()]).toEqual([
      "2001:0db8:0001:0002::/64",
      "2001:0db8:0001:0003::/64",
    ]);
  });

  it("counts an IPv4 address and its IPv6 form together", async () => {
    const limiter = createRateLimiter(10);
    const bindings = { ...env, HTTP_IP_RATE_LIMITER: limiter };
    await probe("192.0.2.1", bindings);
    await probe("::ffff:192.0.2.1", bindings);
    await probe(null, bindings);
    expect([...limiter.calls]).toEqual([
      ["192.0.2.1", 2],
      ["127.0.0.1", 1],
    ]);
  });

  it.each(["false", "FALSE", "0", "off", " Off "])("is disabled by %j", async (flag) => {
    const bindings = {
      ...env,
      HTTP_IP_RATE_LIMITER: createRateLimiter(0),
      HTTP_IP_RATE_LIMIT_ENABLED: flag,
    };
    expect((await probe("192.0.2.1", bindings)).status).toBe(200);
  });

  it.each(["true", "1", "on", "", "no", undefined])("is enabled by %j", async (flag) => {
    const bindings = {
      ...env,
      HTTP_IP_RATE_LIMITER: createRateLimiter(0),
      HTTP_IP_RATE_LIMIT_ENABLED: flag,
    };
    expect((await probe("192.0.2.1", bindings)).status).toBe(429);
  });

  it("is disabled without a binding", async () => {
    const bindings = { ...env, HTTP_IP_RATE_LIMITER: undefined };
    expect((await probe("192.0.2.1", bindings)).status).toBe(200);
  });

  it.each(["/v2", "/v2/pipeline", "/unknown"])("exempts OPTIONS %s", async (path) => {
    // Any use of a binding would throw.
    const res = await send(path, { method: "OPTIONS" }, onlyBindings());
    expect(res.status).toBe(204);
  });
});
