/** Matches the credentials of an `Authorization` header up to the next whitespace. */
const BEARER_CREDENTIALS = /\b(Bearer\s+)\S+/gi;

/**
 * Removes Bearer credentials from a text that is about to be logged or sent to a client.
 *
 * @param text - Text that may contain the value of an `Authorization` header.
 * @returns The text with every token replaced by `<REDACTED_TOKEN>`.
 * @example
 * ```ts
 * redactTokens("Authorization: Bearer secret"); // "Authorization: Bearer <REDACTED_TOKEN>"
 * ```
 */
export function redactTokens(text: string): string {
  return text.replace(BEARER_CREDENTIALS, (_match, scheme: string) => `${scheme}<REDACTED_TOKEN>`);
}

/**
 * Describes an unexpected error for the logs.
 *
 * Errors must not be logged as objects, because their message, stack trace or cause could contain
 * the headers of a request and thereby the token.
 *
 * @param err - Value that was thrown.
 * @returns The stack trace of the error and of its cause, without credentials.
 */
export function describeError(err: unknown): string {
  const describe = (value: unknown) =>
    value instanceof Error ? (value.stack ?? String(value)) : String(value);
  const cause = err instanceof Error ? err.cause : undefined;
  const text = describe(err);
  return redactTokens(cause === undefined ? text : `${text}\nCaused by: ${describe(cause)}`);
}
