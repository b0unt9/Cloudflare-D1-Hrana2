import { HranaError } from "../errors";
import { JsonReader } from "./json-reader";
import {
  type Batch,
  type BatchCond,
  MAX_CONDITION_DEPTH,
  type PipelineReqBody,
  type SqlSource,
  type Stmt,
  type StreamRequest,
} from "./protocol";
import { decodeValue } from "./value";

const decoder = new TextDecoder("utf-8", { fatal: true });

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(body));
  } catch {
    throw new HranaError("PROTOCOL_ERROR", "Request body is not valid JSON");
  }
}

function readSqlSource(reader: JsonReader): SqlSource {
  if (reader.has("sql") === reader.has("sql_id")) {
    throw new HranaError("PROTOCOL_ERROR", "Exactly one of sql and sql_id must be specified");
  }
  return reader.has("sql") ? { sql: reader.string("sql") } : { sqlId: reader.int32("sql_id") };
}

function readStmt(reader: JsonReader): Stmt {
  return {
    source: readSqlSource(reader),
    args: reader.objects("args", decodeValue),
    namedArgs: reader.objects("named_args", (arg) => ({
      name: arg.string("name"),
      value: decodeValue(arg.object("value")),
    })),
    wantRows: reader.boolean("want_rows", true),
  };
}

function readCondition(reader: JsonReader, depth = 1): BatchCond {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new HranaError("PROTOCOL_ERROR", "Batch condition is nested too deeply");
  }
  const readNested = (nested: JsonReader) => readCondition(nested, depth + 1);
  const type = reader.string("type");
  switch (type) {
    case "ok":
    case "error":
      return { type, step: reader.uint32("step") };
    case "not":
      return { type, cond: readNested(reader.object("cond")) };
    case "and":
    case "or":
      return { type, conds: reader.objects("conds", readNested) };
    case "is_autocommit":
      return { type };
    default:
      throw reader.invalid("type", "a condition type");
  }
}

function readBatch(reader: JsonReader): Batch {
  return {
    steps: reader.objects("steps", (step) => ({
      condition: step.has("condition") ? readCondition(step.object("condition")) : null,
      stmt: readStmt(step.object("stmt")),
    })),
  };
}

function readStreamRequest(reader: JsonReader): StreamRequest {
  const type = reader.string("type");
  switch (type) {
    case "execute":
      return { type, stmt: readStmt(reader.object("stmt")) };
    case "batch":
      return { type, batch: readBatch(reader.object("batch")) };
    case "sequence":
    case "describe":
      return { type, source: readSqlSource(reader) };
    case "store_sql":
      return { type, sqlId: reader.int32("sql_id"), sql: reader.string("sql") };
    case "close_sql":
      return { type, sqlId: reader.int32("sql_id") };
    case "close":
      return { type };
    default:
      throw reader.invalid("type", "a Hrana 2 request type");
  }
}

/**
 * Decodes and validates the body of a pipeline request.
 *
 * @param body - Complete request body.
 * @returns The request. Nothing has been executed yet, so a malformed request has no effect.
 * @throws {@link HranaError} `PROTOCOL_ERROR` if the body is not valid UTF-8 or JSON, or if it
 * violates the protocol.
 */
export function decodePipelineRequest(body: Uint8Array): PipelineReqBody {
  const reader = new JsonReader(parseJson(body), "body");
  return {
    baton: reader.optionalString("baton"),
    requests: reader.objects("requests", readStreamRequest),
  };
}
