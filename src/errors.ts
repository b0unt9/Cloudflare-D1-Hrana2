import { describeError, redactTokens } from "./redact";

/** Error codes of the server itself. `docs/protocol-compatibility.md` explains them to users. */
export const HRANA_ERROR_CODES = [
  /** The `Authorization` header is missing or malformed, or contains the wrong token. */
  "AUTH_INVALID",
  /** `AUTH_TOKEN` is missing or too short. */
  "AUTH_MISCONFIGURED",
  /** The client has exceeded its request rate. */
  "RATE_LIMITED",
  /** No resource exists at the requested path. */
  "NOT_FOUND",
  /** The path exists but does not support the HTTP method. */
  "METHOD_NOT_ALLOWED",
  /** The request body exceeds the size limit. */
  "REQUEST_TOO_LARGE",
  /** The results of a pipeline exceed the limit for buffered responses. */
  "RESPONSE_TOO_LARGE",
  /** The request violates the Hrana protocol. */
  "PROTOCOL_ERROR",
  /** The request contains a baton, although the server never issues one. */
  "BATON_INVALID",
  /** The request follows the `close` request of its pipeline. */
  "STREAM_CLOSED",
  /** The server does not implement `describe` requests. */
  "DESCRIBE_NOT_SUPPORTED",
  /** No SQL text is stored under the given `sql_id`. */
  "STORED_SQL_NOT_FOUND",
  /** The SQL text, or all stored SQL texts together, exceed the size that can be stored. */
  "STORED_SQL_TOO_LARGE",
  /** The SQL text contains no statement. */
  "SQL_NO_STATEMENT",
  /** The SQL text contains several statements where one is expected. */
  "SQL_MANY_STATEMENTS",
  /** The SQL text cannot be processed. */
  "SQL_PARSE_ERROR",
  /** The arguments do not match the statement parameters. */
  "ARGS_INVALID",
  /** An integer lies outside the range that JavaScript numbers represent exactly. */
  "INTEGER_OVERFLOW",
  /** The result contains a number that JSON cannot represent. */
  "FLOAT_NOT_FINITE",
  /** A transaction would remain open after the request. */
  "INTERACTIVE_TX_NOT_SUPPORTED",
  /** The statement cannot be part of a transaction that runs as one `DB.batch()` call. */
  "TX_STATEMENT_NOT_SUPPORTED",
  /** The server or D1 failed unexpectedly. */
  "INTERNAL_ERROR",
] as const;

/**
 * Machine-readable error codes returned to clients.
 *
 * SQLite errors are named after their extended result code, such as `SQLITE_CONSTRAINT_UNIQUE`.
 */
export type HranaErrorCode = (typeof HRANA_ERROR_CODES)[number] | `SQLITE_${string}`;

/**
 * HTTP status of the errors that make a whole request fail.
 *
 * All other errors belong to a single statement or stream request and are part of a `200` response.
 */
export const STATUS_BY_CODE: Partial<Record<HranaErrorCode, number>> = {
  PROTOCOL_ERROR: 400,
  BATON_INVALID: 400,
  AUTH_INVALID: 401,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  REQUEST_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  AUTH_MISCONFIGURED: 500,
  RESPONSE_TOO_LARGE: 500,
  INTERNAL_ERROR: 500,
};

/** An error in the form that is sent to clients. */
export interface HranaErrorInfo {
  readonly message: string;
  readonly code: string;
}

/** An error that is safe to report to a client, with a stable {@link HranaErrorCode}. */
export class HranaError extends Error {
  override readonly name = "HranaError";

  /**
   * @param code - Stable machine-readable code.
   * @param message - Human-readable explanation. It must not contain secrets.
   */
  constructor(
    readonly code: HranaErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Converts anything that was thrown into an error that can be sent to a client.
 *
 * Unexpected errors are logged and replaced with a generic message, because their own message could
 * reveal internal details.
 *
 * @param err - Value that was thrown.
 * @returns The error to report, without credentials.
 */
export function toErrorInfo(err: unknown): HranaErrorInfo {
  if (err instanceof HranaError) return { message: redactTokens(err.message), code: err.code };
  console.error("Unexpected error", describeError(err));
  return { message: "Internal server error", code: "INTERNAL_ERROR" };
}
