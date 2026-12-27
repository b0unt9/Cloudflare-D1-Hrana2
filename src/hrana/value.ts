import { Buffer } from "node:buffer";
import { HranaError } from "../errors";
import type { JsonReader } from "./json-reader";
import type { SqlArg, Value } from "./protocol";

/** Decodes Base64 data with or without padding, or returns `null` if it is malformed. */
function decodeBase64(text: string): Uint8Array | null {
  let length = text.length;
  while (length > 0 && text.length - length < 2 && text.charAt(length - 1) === "=") length--;
  // Buffer.from() skips invalid characters, which would silently store other data than intended.
  const bytes = Buffer.from(text, "base64");
  if (length % 4 === 1 || bytes.byteLength !== Math.floor((length * 3) / 4)) return null;
  // The result may be a view of a shared pool, so copy the bytes out of it.
  return new Uint8Array(bytes);
}

/**
 * Decodes a Hrana value that a client sent as an argument.
 *
 * @param reader - JSON object of the value.
 * @returns The decoded value. The range of integers is checked later, when they are bound.
 * @throws {@link HranaError} `PROTOCOL_ERROR` if the value is malformed, if a float is not finite,
 * or if a blob is not valid Base64.
 */
export function decodeValue(reader: JsonReader): SqlArg {
  const type = reader.string("type");
  switch (type) {
    case "null":
      return { type };
    case "integer": {
      const text = reader.string("value");
      // The length limit keeps BigInt from parsing arbitrarily long input.
      if (!/^[+-]?\d{1,20}$/.test(text)) throw reader.invalid("value", "a decimal integer");
      return { type, value: BigInt(text) };
    }
    case "float":
      return { type, value: reader.number("value") };
    case "text":
      return { type, value: reader.string("value") };
    case "blob": {
      const bytes = decodeBase64(reader.string("base64"));
      if (bytes === null) throw reader.invalid("base64", "Base64 data");
      return { type, value: bytes };
    }
    default:
      throw reader.invalid("type", "a value type");
  }
}

/**
 * Encodes a value of a D1 result row.
 *
 * D1 returns blobs as arrays of byte values. Typed arrays and array buffers are accepted as well, so
 * that a change of this representation cannot corrupt data.
 *
 * @param value - Value as returned by D1.
 * @returns The Hrana value. Whole numbers in the safe range become integers, because D1 does not
 * distinguish them from `REAL` values.
 * @throws {@link HranaError} `FLOAT_NOT_FINITE` if the value is infinite or not a number.
 */
export function encodeValue(value: unknown): Value {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "text", value };
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) return { type: "integer", value: String(value) };
    if (!Number.isFinite(value)) {
      // JSON.stringify() would silently write null.
      throw new HranaError("FLOAT_NOT_FINITE", `JSON cannot represent the number ${value}`);
    }
    return { type: "float", value };
  }
  if (Array.isArray(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return { type: "blob", base64: encodeBase64(value) };
  }
  throw new Error(`D1 returned a value of the unexpected type ${typeof value}`);
}

function encodeBase64(bytes: number[] | Uint8Array | ArrayBuffer): string {
  const buf = bytes instanceof ArrayBuffer ? Buffer.from(bytes) : Buffer.from(bytes);
  return buf.toString("base64");
}
