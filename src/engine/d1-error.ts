import { HranaError } from "../errors";
import { describeError } from "../redact";

/**
 * Matches messages such as `D1_ERROR: UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT`.
 *
 * Some versions of D1 append the extended result code in the form
 * `(extended: SQLITE_CONSTRAINT_UNIQUE)`.
 */
const SQLITE_MESSAGE =
  /^(?:D1_[A-Z_]+: )?(?<message>.*?)(?: at offset \d+)?: (?<code>SQLITE_[A-Z_]+)(?: \(extended: (?<extended>SQLITE_[A-Z_]+)\))?$/s;

/**
 * Converts an error thrown by a D1 call.
 *
 * D1 reports the SQLite result code only as part of the message. The offset it reports is dropped,
 * because it refers to the SQL text after parameters have been rewritten.
 *
 * @param err - Value that was thrown.
 * @returns An error whose code is the most specific SQLite result code in the message. Errors
 * without one, such as an overloaded database, are logged and become `INTERNAL_ERROR`.
 */
export function fromD1Error(err: unknown): HranaError {
  const text = err instanceof Error ? err.message : String(err);
  const { message, code, extended } = SQLITE_MESSAGE.exec(text)?.groups ?? {};
  if (code !== undefined) {
    return new HranaError((extended ?? code) as `SQLITE_${string}`, message ?? text);
  }
  console.error("D1 request failed", describeError(err));
  return new HranaError(
    "INTERNAL_ERROR",
    text.replace(/^D1_[A-Z_]+: /, () => ""),
  );
}
