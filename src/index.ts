import { authenticate } from "./auth";
import { executePipeline } from "./engine/pipeline";
import type { Env } from "./env";
import { HranaError } from "./errors";
import { decodePipelineRequest } from "./hrana/request";
import {
  errorResponse,
  methodNotAllowed,
  PIPELINE_PATH,
  preflightResponse,
  readBody,
  VERSION_PATH,
  withCommonHeaders,
} from "./http";
import { enforceRateLimit } from "./rate-limit";

async function route(req: Request, env: Env): Promise<Response> {
  if (req.method === "OPTIONS") return preflightResponse();
  const { pathname } = new URL(req.url);

  if (pathname === VERSION_PATH) {
    await enforceRateLimit(req, env);
    // Must work without a token, because clients check the version before they authenticate.
    return req.method === "GET" ? new Response(null) : methodNotAllowed("GET");
  }
  if (pathname === PIPELINE_PATH) {
    await enforceRateLimit(req, env);
    if (req.method !== "POST") return methodNotAllowed("POST");
    // Must come before the body is read, so that strangers cannot make the Worker buffer 15 MiB.
    await authenticate(req, env);
    const body = decodePipelineRequest(await readBody(req));
    return Response.json(await executePipeline(env.DB, body));
  }
  throw new HranaError("NOT_FOUND", "Not found");
}

/** Entry point of the Worker. Errors are reported as JSON and never thrown. */
export default {
  async fetch(req, env): Promise<Response> {
    let res: Response;
    try {
      res = await route(req, env);
    } catch (err) {
      res = errorResponse(err);
    }
    return withCommonHeaders(res);
  },
} satisfies ExportedHandler<Env>;
