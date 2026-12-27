import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Env } from "../../src/env";
import type { PipelineRespBody, StreamResult } from "../../src/hrana/protocol";
import worker from "../../src/index";

export const ORIGIN = "https://db.example.com";

/** Sends a request to the Worker, optionally with other bindings than the configured ones. */
export const send = (
  path: string,
  init?: RequestInit<IncomingRequestCfProperties>,
  bindings: Env = env,
): Promise<Response> => worker.fetch(new Request(`${ORIGIN}${path}`, init), bindings);

/** Sends a pipeline body with a valid token. */
export const post = (body: BodyInit, bindings: Env = env): Promise<Response> =>
  send(
    "/v2/pipeline",
    { method: "POST", headers: { Authorization: `Bearer ${env.AUTH_TOKEN}` }, body },
    bindings,
  );

/** Executes stream requests in the JSON format of the protocol and returns their results. */
export async function pipeline(...requests: object[]): Promise<readonly StreamResult[]> {
  const res = await post(JSON.stringify({ baton: null, requests }));
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/json");
  const body = await res.json<PipelineRespBody>();
  expect(body.baton).toBeNull();
  expect(body.base_url).toBeNull();
  expect(body.results).toHaveLength(requests.length);
  return body.results;
}

/**
 * Creates bindings that fail on any use, to prove that a request does not cause further operations.
 *
 * @param allowed - Bindings and variables that the request may use.
 */
export function onlyBindings(allowed: Partial<Env> = {}): Env {
  return new Proxy(allowed as Env, {
    get(target, name) {
      if (name in target) return Reflect.get(target, name);
      throw new Error(`Unexpected use of the binding ${String(name)}`);
    },
  });
}

/** Asserts that a response reports an error in the form that Hrana clients understand. */
export async function expectError(res: Response, status: number, code: string): Promise<void> {
  expect(await res.json()).toEqual({ code, message: expect.any(String) });
  expect(res.status).toBe(status);
  expect(res.headers.get("Content-Type")).toBe("application/json");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
}
