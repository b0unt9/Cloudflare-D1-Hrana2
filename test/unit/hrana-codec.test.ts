import { describe, expect, it } from "vitest";
import { MAX_CONDITION_DEPTH, type StreamRequest } from "../../src/hrana/protocol";
import { decodePipelineRequest } from "../../src/hrana/request";
import { encodeValue } from "../../src/hrana/value";
import { expectHranaError } from "../support/hrana-error";
import { UNICODE_SAMPLES } from "../support/samples";

const encoder = new TextEncoder();
const decodeText = (json: string) => decodePipelineRequest(encoder.encode(json));
const decode = (body: unknown) => decodeText(JSON.stringify(body));

/** Decodes a pipeline with a single request. */
const decodeOne = (req: unknown): StreamRequest | undefined =>
  decode({ requests: [req] }).requests[0];

/** Decodes a single argument, given as JSON text because JSON.stringify() alters some numbers. */
function decodeArg(json: string) {
  const { requests } = decodeText(
    `{"requests":[{"type":"execute","stmt":{"sql":"SELECT ?","args":[${json}]}}]}`,
  );
  return requests[0]?.type === "execute" ? requests[0].stmt.args[0] : undefined;
}

describe("decodePipelineRequest", () => {
  it("decodes every request type", () => {
    const stmt = { source: { sql: "SELECT 1" }, args: [], namedArgs: [], wantRows: true };
    const requests = [
      { type: "execute", stmt: { sql: "SELECT 1" } },
      { type: "batch", batch: { steps: [{ stmt: { sql: "SELECT 1", want_rows: null } }] } },
      { type: "sequence", sql: "SELECT 1" },
      { type: "describe", sql_id: 7 },
      { type: "store_sql", sql_id: -1, sql: "SELECT 1" },
      { type: "close_sql", sql_id: 0 },
      { type: "close" },
    ];
    expect(decode({ baton: null, requests })).toEqual({
      baton: null,
      requests: [
        { type: "execute", stmt },
        { type: "batch", batch: { steps: [{ condition: null, stmt }] } },
        { type: "sequence", source: { sql: "SELECT 1" } },
        { type: "describe", source: { sqlId: 7 } },
        { type: "store_sql", sqlId: -1, sql: "SELECT 1" },
        { type: "close_sql", sqlId: 0 },
        { type: "close" },
      ],
    });
  });

  it("decodes arguments and want_rows", () => {
    const req = decodeOne({
      type: "execute",
      stmt: {
        sql_id: 1,
        args: [{ type: "text", value: "안녕" }],
        named_args: [{ name: ":имя", value: { type: "null" } }],
        want_rows: false,
      },
    });
    expect(req).toEqual({
      type: "execute",
      stmt: {
        source: { sqlId: 1 },
        args: [{ type: "text", value: "안녕" }],
        namedArgs: [{ name: ":имя", value: { type: "null" } }],
        wantRows: false,
      },
    });
  });

  it("decodes nested conditions", () => {
    const condition = {
      type: "and",
      conds: [
        { type: "or", conds: [] },
        { type: "not", cond: { type: "ok", step: 0 } },
        { type: "error", step: 1 },
        { type: "is_autocommit" },
      ],
    };
    const req = decodeOne({ type: "batch", batch: { steps: [{ condition, stmt: { sql: "x" } }] } });
    expect(req).toMatchObject({ batch: { steps: [{ condition }] } });
  });

  it("limits the depth of conditions", async () => {
    const nest = (depth: number) => {
      let condition: object = { type: "ok", step: 0 };
      for (let i = 1; i < depth; i++) condition = { type: "not", cond: condition };
      return { type: "batch", batch: { steps: [{ condition, stmt: { sql: "x" } }] } };
    };
    expect(decodeOne(nest(MAX_CONDITION_DEPTH))).toBeDefined();
    await expectHranaError(() => decodeOne(nest(MAX_CONDITION_DEPTH + 1)), "PROTOCOL_ERROR");
  });

  it.each<[string, unknown]>([
    ["a missing type", {}],
    ["an unknown type", { type: "open_cursor" }],
    ["a Hrana 3 request", { type: "get_autocommit" }],
    ["an inherited property", { type: "constructor" }],
    ["a missing statement", { type: "execute" }],
    ["no SQL text", { type: "execute", stmt: {} }],
    ["both sql and sql_id", { type: "sequence", sql: "x", sql_id: 1 }],
    ["SQL that is not a string", { type: "sequence", sql: 1 }],
    ["a fractional sql_id", { type: "close_sql", sql_id: 1.5 }],
    ["a large sql_id", { type: "close_sql", sql_id: 2 ** 31 }],
    ["args that are not an array", { type: "execute", stmt: { sql: "x", args: {} } }],
    ["an arg that is not an object", { type: "execute", stmt: { sql: "x", args: [1] } }],
    ["a named arg without a name", { type: "execute", stmt: { sql: "x", named_args: [{}] } }],
    ["want_rows that is not a boolean", { type: "execute", stmt: { sql: "x", want_rows: 1 } }],
    [
      "a negative step",
      {
        type: "batch",
        batch: { steps: [{ condition: { type: "ok", step: -1 }, stmt: { sql: "x" } }] },
      },
    ],
    [
      "an unknown condition",
      { type: "batch", batch: { steps: [{ condition: { type: "xor" }, stmt: { sql: "x" } }] } },
    ],
  ])("rejects %s", async (_label, req) => {
    await expectHranaError(() => decodeOne(req), "PROTOCOL_ERROR");
  });

  it.each(["", "{", "null", "[]", '{"baton":1}', '{"requests":{}}', '{"requests":[null]}'])(
    "rejects the body %j",
    async (json) => {
      await expectHranaError(() => decodeText(json), "PROTOCOL_ERROR");
    },
  );
});

describe("argument values", () => {
  it.each(["0", "-1", "+5", "9007199254740991", "-9007199254740991", "9223372036854775807"])(
    "decodes the integer %s exactly",
    (value) => {
      expect(decodeArg(JSON.stringify({ type: "integer", value }))).toEqual({
        type: "integer",
        value: BigInt(value),
      });
    },
  );

  it.each(UNICODE_SAMPLES)("decodes the text %j", (value) => {
    expect(decodeArg(JSON.stringify({ type: "text", value }))).toEqual({ type: "text", value });
  });

  it.each<[string, number[]]>([
    ["", []],
    ["AA==", [0]],
    ["AA", [0]],
    ["AP8=", [0, 255]],
    ["AP8", [0, 255]],
    ["/+8B", [255, 239, 1]],
  ])("decodes the blob %j", (base64, bytes) => {
    expect(decodeArg(JSON.stringify({ type: "blob", base64 }))).toEqual({
      type: "blob",
      value: new Uint8Array(bytes),
    });
  });

  it.each([
    '{"type":"blob","base64":"A"}',
    '{"type":"blob","base64":"AAAAA"}',
    '{"type":"blob","base64":"A=A="}',
    '{"type":"blob","base64":"AA==="}',
    '{"type":"blob","base64":"!!!!"}',
    '{"type":"blob","base64":"AAA한"}',
    '{"type":"blob","value":"AAAA"}',
    '{"type":"integer","value":5}',
    '{"type":"integer","value":""}',
    '{"type":"integer","value":"1.5"}',
    '{"type":"integer","value":"0x10"}',
    '{"type":"integer","value":" 1"}',
    `{"type":"integer","value":"${"9".repeat(21)}"}`,
    '{"type":"float","value":"1.5"}',
    '{"type":"float","value":null}',
    '{"type":"float","value":1e999}',
    '{"type":"float","value":-1e999}',
    '{"type":"text"}',
    '{"type":"bool","value":true}',
  ])("rejects %s", async (json) => {
    await expectHranaError(() => decodeArg(json), "PROTOCOL_ERROR");
  });
});

describe("encodeValue", () => {
  it.each<[unknown, object]>([
    [null, { type: "null" }],
    ["", { type: "text", value: "" }],
    ["한국어 👩‍👩‍👧", { type: "text", value: "한국어 👩‍👩‍👧" }],
    [0, { type: "integer", value: "0" }],
    [-0, { type: "integer", value: "0" }],
    [5, { type: "integer", value: "5" }],
    [Number.MAX_SAFE_INTEGER, { type: "integer", value: "9007199254740991" }],
    [Number.MIN_SAFE_INTEGER, { type: "integer", value: "-9007199254740991" }],
    [2 ** 53, { type: "float", value: 2 ** 53 }],
    [-(2 ** 53), { type: "float", value: -(2 ** 53) }],
    [1.5, { type: "float", value: 1.5 }],
    [1e300, { type: "float", value: 1e300 }],
  ])("encodes %j", (value, expected) => {
    expect(encodeValue(value)).toEqual(expected);
  });

  it("encodes every representation of a blob", () => {
    const bytes = [0, 128, 255];
    const expected = { type: "blob", base64: "AID/" };
    expect(encodeValue(bytes)).toEqual(expected);
    expect(encodeValue(new Uint8Array(bytes))).toEqual(expected);
    expect(encodeValue(new Uint8Array([9, ...bytes, 9]).subarray(1, 4))).toEqual(expected);
    expect(encodeValue(new Uint8Array(bytes).buffer)).toEqual(expected);
    expect(encodeValue([])).toEqual({ type: "blob", base64: "" });
  });

  it.each([Number.NaN, Infinity, -Infinity])("rejects %d", async (value) => {
    await expectHranaError(() => encodeValue(value), "FLOAT_NOT_FINITE");
  });

  it("fails for a value that D1 cannot return", () => {
    expect(() => encodeValue(undefined)).toThrow(/unexpected type undefined/);
  });
});
