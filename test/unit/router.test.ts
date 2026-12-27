import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_REQUEST_BYTES } from "../../src/http";
import { expectError, onlyBindings, post, send } from "../support/requests";

/** Permits the rate limiter but neither the token nor D1. */
const RATE_LIMIT_ONLY = onlyBindings({ HTTP_IP_RATE_LIMITER: undefined });

describe("routes", () => {
  it("answers version checks without a token or D1", async () => {
    const res = await send("/v2", undefined, RATE_LIMIT_ONLY);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it.each(["/v2", "/v2/pipeline", "/", "/unknown"])("answers preflights of %s", async (path) => {
    const res = await send(path, { method: "OPTIONS" }, onlyBindings());
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-max-age": "86400",
      "x-content-type-options": "nosniff",
    });
  });

  it.each([
    ["POST", "/v2", "GET, OPTIONS"],
    ["PUT", "/v2", "GET, OPTIONS"],
    ["GET", "/v2/pipeline", "POST, OPTIONS"],
    ["DELETE", "/v2/pipeline", "POST, OPTIONS"],
  ])("rejects %s %s", async (method, path, allow) => {
    const res = await send(path, { method }, RATE_LIMIT_ONLY);
    expect(res.headers.get("Allow")).toBe(allow);
    await expectError(res, 405, "METHOD_NOT_ALLOWED");
  });

  it.each(["/", "/v2/", "/v2/pipeline/", "/v2/cursor", "/v3", "/v3/pipeline", "/V2", "//v2"])(
    "does not know %s",
    async (path) => {
      await expectError(await send(path, undefined, onlyBindings()), 404, "NOT_FOUND");
    },
  );
});

describe("request bodies", () => {
  /** Creates a body without a known length, so that the request has no `Content-Length`. */
  function stream(chunks: number, chunkBytes: number) {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ === chunks) controller.close();
        else controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
      },
    });
    return { body, getSent: () => sent };
  }

  it("rejects a chunked body as soon as it exceeds the limit", async () => {
    const chunkBytes = 1024 * 1024;
    const { body, getSent } = stream(100, chunkBytes);
    await expectError(await post(body), 413, "REQUEST_TOO_LARGE");
    expect(getSent()).toBeLessThan(MAX_REQUEST_BYTES / chunkBytes + 4);
  });

  it("rejects a body whose declared length exceeds the limit", async () => {
    const res = await post(new Uint8Array(MAX_REQUEST_BYTES + 1));
    await expectError(res, 413, "REQUEST_TOO_LARGE");
  });

  it("accepts a body of exactly the maximum size", async () => {
    const json = '{"requests":[]}';
    const res = await post(json.padEnd(MAX_REQUEST_BYTES));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ baton: null, base_url: null, results: [] });
  });

  it.each<[string, BodyInit]>([
    ["no body", ""],
    ["invalid JSON", "{"],
    ["invalid UTF-8", new Uint8Array([0x22, 0xff, 0x22])],
    ["an array", "[]"],
    ["an unknown request type", '{"requests":[{"type":"get_autocommit"}]}'],
  ])("rejects %s", async (_label, body) => {
    await expectError(await post(body), 400, "PROTOCOL_ERROR");
  });

  it("rejects a baton before it executes anything", async () => {
    const body = JSON.stringify({
      baton: "b",
      requests: [{ type: "sequence", sql: "CREATE TABLE t (a)" }],
    });
    const bindings = onlyBindings({
      AUTH_TOKEN: env.AUTH_TOKEN,
      HTTP_IP_RATE_LIMITER: undefined,
      DB: {} as D1Database,
    });
    await expectError(await post(body, bindings), 400, "BATON_INVALID");
  });
});
