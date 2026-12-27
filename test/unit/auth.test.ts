import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { authenticate } from "../../src/auth";
import { HranaError } from "../../src/errors";
import { errorResponse } from "../../src/http";
import { describeError, redactTokens } from "../../src/redact";
import { expectHranaError } from "../support/hrana-error";
import { expectError, ORIGIN, onlyBindings, send } from "../support/requests";

const TOKEN = "a-valid-token-with-32-bytes-or-more";

const verify = (authorization: string | null, token: string | undefined = TOKEN) =>
  authenticate(
    new Request(ORIGIN, {
      headers: authorization === null ? {} : { Authorization: authorization },
    }),
    token === undefined ? {} : { AUTH_TOKEN: token },
  );

describe("authenticate", () => {
  it.each([`Bearer ${TOKEN}`, `bearer ${TOKEN}`])("accepts %j", async (header) => {
    await expect(verify(header)).resolves.toBeUndefined();
  });

  it("accepts a token of exactly 32 bytes", async () => {
    const token = "x".repeat(32);
    await expect(verify(`Bearer ${token}`, token)).resolves.toBeUndefined();
  });

  it.each([
    null,
    "",
    "Bearer",
    "Bearer ",
    TOKEN,
    `Basic ${TOKEN}`,
    `Token ${TOKEN}`,
    `Bearer  ${TOKEN}`,
    `Bearer\t${TOKEN}`,
    `Bearer ${TOKEN} extra`,
    `Bearer ${TOKEN}, Bearer ${TOKEN}`,
    `XBearer ${TOKEN}`,
  ])("rejects the malformed header %j", async (header) => {
    await expectHranaError(() => verify(header), "AUTH_INVALID");
  });

  it.each([
    ["of the same length", `${TOKEN.slice(0, -1)}X`],
    ["that is a prefix", TOKEN.slice(0, -1)],
    ["that is longer", `${TOKEN}e`],
    ["in another letter case", TOKEN.toUpperCase()],
    ["that is short", "x"],
  ])("rejects a wrong token %s", async (_label, token) => {
    await expectHranaError(() => verify(`Bearer ${token}`), "AUTH_INVALID");
  });

  it("compares digests of equal length in constant time", async () => {
    const compare = vi.spyOn(crypto.subtle, "timingSafeEqual");
    await expectHranaError(() => verify("Bearer x"), "AUTH_INVALID");
    expect(compare).toHaveBeenCalledOnce();
    const lengths = compare.mock.calls[0]?.map((digest) => digest.byteLength);
    expect(lengths).toEqual([32, 32]);
    compare.mockRestore();
  });

  it("fails closed without a configured token", async () => {
    await expectHranaError(
      () => authenticate(new Request(ORIGIN, { headers: { Authorization: "Bearer x" } }), {}),
      "AUTH_MISCONFIGURED",
    );
  });

  it.each(["", "x".repeat(31)])("fails closed with the short token %j", async (token) => {
    await expectHranaError(() => verify(`Bearer ${token}`, token), "AUTH_MISCONFIGURED");
  });

  it("measures the configured token in UTF-8 bytes", async () => {
    // Eleven characters of three bytes each.
    await expectHranaError(() => verify("Bearer x", "열쇠".repeat(5)), "AUTH_MISCONFIGURED");
    await expectHranaError(() => verify("Bearer x", "열".repeat(11)), "AUTH_INVALID");
  });
});

describe("POST /v2/pipeline without access", () => {
  const forbidBody = () =>
    new ReadableStream({
      pull() {
        throw new Error("The body must not be read");
      },
    });

  it("responds with 401 before it reads the body or uses D1", async () => {
    const res = await send(
      "/v2/pipeline",
      { method: "POST", headers: { Authorization: "Bearer wrong" }, body: forbidBody() },
      onlyBindings({ AUTH_TOKEN: env.AUTH_TOKEN, HTTP_IP_RATE_LIMITER: undefined }),
    );
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    await expectError(res, 401, "AUTH_INVALID");
  });

  it("responds with 500 if the token is not configured", async () => {
    const res = await send(
      "/v2/pipeline",
      { method: "POST", headers: { Authorization: "Bearer " }, body: "{}" },
      onlyBindings({ AUTH_TOKEN: "short", HTTP_IP_RATE_LIMITER: undefined }),
    );
    await expectError(res, 500, "AUTH_MISCONFIGURED");
  });
});

describe("redactTokens", () => {
  it.each([
    [`Bearer ${TOKEN}`, "Bearer <REDACTED_TOKEN>"],
    [`authorization: bearer ${TOKEN}\nHost: a`, "authorization: bearer <REDACTED_TOKEN>\nHost: a"],
    ["Bearer $& and Bearer $1", "Bearer <REDACTED_TOKEN> and Bearer <REDACTED_TOKEN>"],
    ["Bearer 열쇠-ключ", "Bearer <REDACTED_TOKEN>"],
  ])("redacts %j", (text, expected) => {
    expect(redactTokens(text)).toBe(expected);
  });

  it.each(['near "t": syntax error', "no such column: forbearer"])("does not change %j", (text) => {
    expect(redactTokens(text)).toBe(text);
  });
});

describe("describeError", () => {
  it("redacts the message, the stack trace and the cause", () => {
    const cause = new Error(`cause Bearer ${TOKEN}`);
    const text = describeError(new Error(`message Bearer ${TOKEN}`, { cause }));
    expect(text).toContain("message Bearer <REDACTED_TOKEN>");
    expect(text).toContain("Caused by: Error: cause Bearer <REDACTED_TOKEN>");
    expect(text).toMatch(/\n\s+at /);
    expect(text).not.toContain(TOKEN);
  });

  it("accepts values that are not errors", () => {
    expect(describeError(`Bearer ${TOKEN}`)).toBe("Bearer <REDACTED_TOKEN>");
    expect(describeError(undefined)).toBe("undefined");
  });
});

describe("errorResponse", () => {
  it("redacts the message that is sent to the client", async () => {
    const res = errorResponse(new HranaError("NOT_FOUND", `Unknown: Bearer ${TOKEN}`));
    expect(await res.json()).toEqual({
      code: "NOT_FOUND",
      message: "Unknown: Bearer <REDACTED_TOKEN>",
    });
  });

  it("logs an unexpected error without its token and hides its message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = errorResponse(new Error(`secret detail, Bearer ${TOKEN}`));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ code: "INTERNAL_ERROR", message: "Internal server error" });
    expect(log).toHaveBeenCalledOnce();
    expect(String(log.mock.calls[0])).toContain("secret detail, Bearer <REDACTED_TOKEN>");
    log.mockRestore();
  });
});
