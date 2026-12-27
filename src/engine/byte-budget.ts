import { Buffer } from "node:buffer";
import { HranaError, type HranaErrorInfo } from "../errors";
import type { Value } from "../hrana/protocol";

/** Maximum approximate size of the results that are held in memory for one pipeline. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Approximate size of an encoded value or column without its content, such as `{"type":"text"}`. */
const VALUE_OVERHEAD_BYTES = 24;
/** Approximate size of an encoded statement result or error without its content. */
const ENTRY_OVERHEAD_BYTES = 80;

/** Counts the bytes that JSON adds to a string by escaping characters. */
function countEscapeBytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // `\"`, `\\` and `\n` take one additional byte, and other control characters such as `\u0001` five.
    if (c === 0x22 || c === 0x5c || (c >= 0x08 && c <= 0x0d && c !== 0x0b)) bytes += 1;
    else if (c < 0x20) bytes += 5;
  }
  return bytes;
}

function estimateTextBytes(text: string): number {
  return Buffer.byteLength(text) + countEscapeBytes(text);
}

/**
 * Limits the memory that the results of a pipeline take up.
 *
 * Column names and error messages count as well. Both can contain long pieces of the SQL text, which
 * a client may store once and then execute many times.
 */
export class ByteBudget {
  #remaining: number;

  /**
   * Starts with the whole limit available.
   *
   * @param limitBytes - Limit in bytes. Defaults to {@link MAX_RESPONSE_BYTES}.
   */
  constructor(private readonly limitBytes: number = MAX_RESPONSE_BYTES) {
    this.#remaining = limitBytes;
  }

  /**
   * Accounts for the start of a statement result.
   *
   * @param columnNames - Names of all columns.
   * @throws {@link HranaError} `RESPONSE_TOO_LARGE` if it does not fit.
   */
  addResult(columnNames: readonly string[]): void {
    let bytes = ENTRY_OVERHEAD_BYTES;
    for (const name of columnNames) bytes += VALUE_OVERHEAD_BYTES + estimateTextBytes(name);
    this.#consume(bytes);
  }

  /**
   * Accounts for a value of a result row.
   *
   * @param value - Encoded value.
   * @throws {@link HranaError} `RESPONSE_TOO_LARGE` if it does not fit.
   */
  addValue(value: Value): void {
    let bytes = VALUE_OVERHEAD_BYTES;
    if (value.type === "text") bytes += estimateTextBytes(value.value);
    else if (value.type === "blob") bytes += value.base64.length;
    this.#consume(bytes);
  }

  /**
   * Accounts for the error of a statement or stream request.
   *
   * @param err - Error as it is sent to the client.
   * @throws {@link HranaError} `RESPONSE_TOO_LARGE` if it does not fit.
   */
  addError(err: HranaErrorInfo): void {
    this.#consume(ENTRY_OVERHEAD_BYTES + estimateTextBytes(err.message));
  }

  #consume(bytes: number): void {
    this.#remaining -= bytes;
    if (this.#remaining < 0) {
      throw new HranaError(
        "RESPONSE_TOO_LARGE",
        `The results exceed the limit of ${this.limitBytes} bytes`,
      );
    }
  }
}

/**
 * Reports whether an error has to fail the HTTP request instead of a single statement.
 *
 * @param err - Value that was thrown.
 * @returns `true` if the {@link ByteBudget} of the pipeline is used up.
 */
export function isResponseTooLarge(err: unknown): boolean {
  return err instanceof HranaError && err.code === "RESPONSE_TOO_LARGE";
}
