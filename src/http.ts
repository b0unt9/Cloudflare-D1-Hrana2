import { HranaError, type HranaErrorCode, STATUS_BY_CODE, toErrorInfo } from "./errors";

/** Path that clients can request without a token to check whether the server supports Hrana 2. */
export const VERSION_PATH = "/v2";

/** Path that executes SQL. */
export const PIPELINE_PATH = "/v2/pipeline";

/** Maximum size of a request body. */
export const MAX_REQUEST_BYTES = 15 * 1024 * 1024;

const PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

/**
 * Creates the response to a CORS preflight request.
 *
 * @returns A `204` response that permits every request the server supports.
 */
export function preflightResponse(): Response {
  return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
}

/**
 * Creates the response for an error.
 *
 * Official clients read the error message only if the `Content-Type` is exactly `application/json`,
 * which is what `Response.json()` sets.
 *
 * @param err - Value that was thrown.
 * @param headers - Additional response headers.
 * @returns A JSON response whose status matches the error code, or `500` for unexpected errors.
 */
export function errorResponse(err: unknown, headers: Record<string, string> = {}): Response {
  const info = toErrorInfo(err);
  const status = STATUS_BY_CODE[info.code as HranaErrorCode] ?? 500;
  return Response.json(info, {
    status,
    headers: status === 401 ? { "WWW-Authenticate": "Bearer", ...headers } : headers,
  });
}

/**
 * Creates the response for an HTTP method that a path does not support.
 *
 * @param allowed - Method that the path supports.
 * @returns A `405` response with an `Allow` header.
 */
export function methodNotAllowed(allowed: string): Response {
  const err = new HranaError("METHOD_NOT_ALLOWED", `Expected method ${allowed}`);
  return errorResponse(err, { Allow: `${allowed}, OPTIONS` });
}

/**
 * Adds the headers that every response needs.
 *
 * Clients authenticate with a token instead of cookies, so any origin may use the server.
 *
 * @param res - Response with mutable headers, which are changed in place.
 * @returns The same response.
 */
export function withCommonHeaders(res: Response): Response {
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("X-Content-Type-Options", "nosniff");
  return res;
}

/**
 * Reads a request body of limited size.
 *
 * The limit applies to the bytes that arrive, because `Content-Length` may be missing or wrong.
 *
 * @param req - Request to read.
 * @param limitBytes - Maximum number of bytes.
 * @returns The complete body.
 * @throws {@link HranaError} `REQUEST_TOO_LARGE` if the body exceeds the limit.
 */
export async function readBody(
  req: Request,
  limitBytes: number = MAX_REQUEST_BYTES,
): Promise<Uint8Array> {
  const tooLarge = () =>
    new HranaError("REQUEST_TOO_LARGE", `Request body exceeds the limit of ${limitBytes} bytes`);
  if (Number(req.headers.get("Content-Length") ?? 0) > limitBytes) throw tooLarge();

  const chunks: Uint8Array[] = [];
  let length = 0;
  if (req.body !== null) {
    // Leaving the loop with an error cancels the rest of the body.
    for await (const chunk of req.body) {
      length += chunk.byteLength;
      if (length > limitBytes) throw tooLarge();
      chunks.push(chunk);
    }
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
