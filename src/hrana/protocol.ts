import type { HranaErrorInfo } from "../errors";

/**
 * Structures of the Hrana 2 HTTP protocol.
 *
 * Requests are described as they are after validation, with decoded arguments. Responses are
 * described exactly as they appear in JSON.
 */

/** An argument of a statement, decoded from its JSON representation. */
export type SqlArg =
  | { readonly type: "null" }
  | { readonly type: "integer"; readonly value: bigint }
  | { readonly type: "float"; readonly value: number }
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "blob"; readonly value: Uint8Array };

/** An argument that is bound to a statement parameter by name. */
export interface NamedArg {
  /** Parameter name, with or without its `:`, `@` or `$` prefix. */
  readonly name: string;
  readonly value: SqlArg;
}

/** SQL text that is given directly or by the ID under which it was stored. */
export type SqlSource = { readonly sql: string } | { readonly sqlId: number };

/** A statement with its arguments. */
export interface Stmt {
  readonly source: SqlSource;
  readonly args: readonly SqlArg[];
  readonly namedArgs: readonly NamedArg[];
  /** Whether to return the rows that the statement produces. */
  readonly wantRows: boolean;
}

/**
 * Condition that decides whether a batch step runs.
 *
 * Hrana 2 does not define `is_autocommit`, but the server accepts it from clients that send it.
 */
export type BatchCond =
  | { readonly type: "ok"; readonly step: number }
  | { readonly type: "error"; readonly step: number }
  | { readonly type: "not"; readonly cond: BatchCond }
  | { readonly type: "and"; readonly conds: readonly BatchCond[] }
  | { readonly type: "or"; readonly conds: readonly BatchCond[] }
  | { readonly type: "is_autocommit" };

/** Maximum nesting depth of a {@link BatchCond}, which bounds the recursion of its evaluation. */
export const MAX_CONDITION_DEPTH = 100;

/** A statement of a batch. It always runs if its condition is `null`. */
export interface BatchStep {
  readonly condition: BatchCond | null;
  readonly stmt: Stmt;
}

/** Statements that are executed in order. */
export interface Batch {
  readonly steps: readonly BatchStep[];
}

/** A request in a pipeline. */
export type StreamRequest =
  | { readonly type: "execute"; readonly stmt: Stmt }
  | { readonly type: "batch"; readonly batch: Batch }
  | { readonly type: "sequence"; readonly source: SqlSource }
  | { readonly type: "describe"; readonly source: SqlSource }
  | { readonly type: "store_sql"; readonly sqlId: number; readonly sql: string }
  | { readonly type: "close_sql"; readonly sqlId: number }
  | { readonly type: "close" };

/** Body of a pipeline request. */
export interface PipelineReqBody {
  /** Baton of an earlier response. The server never issues one, so only `null` is valid. */
  readonly baton: string | null;
  readonly requests: readonly StreamRequest[];
}

/** A value in a result row. */
export type Value =
  | { readonly type: "null" }
  /** Decimal representation, because JSON numbers lose precision in many clients. */
  | { readonly type: "integer"; readonly value: string }
  | { readonly type: "float"; readonly value: number }
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "blob"; readonly base64: string };

/** A result column. D1 does not expose declared types. */
export interface Col {
  readonly name: string;
  readonly decltype: null;
}

/** Result of one statement. */
export interface StmtResult {
  readonly cols: readonly Col[];
  readonly rows: readonly (readonly Value[])[];
  readonly affected_row_count: number;
  /** Decimal row ID, or `null` if the statement inserted no row. */
  readonly last_insert_rowid: string | null;
}

/** Results by step index. Both entries of a step that did not run are `null`. */
export interface BatchResult {
  readonly step_results: readonly (StmtResult | null)[];
  readonly step_errors: readonly (HranaErrorInfo | null)[];
}

/** Successful responses to a {@link StreamRequest}. */
export type StreamResponse =
  | { readonly type: "execute"; readonly result: StmtResult }
  | { readonly type: "batch"; readonly result: BatchResult }
  | { readonly type: "sequence" | "store_sql" | "close_sql" | "close" };

/** Outcome of a single request. An error does not stop the requests after it. */
export type StreamResult =
  | { readonly type: "ok"; readonly response: StreamResponse }
  | { readonly type: "error"; readonly error: HranaErrorInfo };

/** Body of a pipeline response, with one result per request. */
export interface PipelineRespBody {
  /** Always `null`, because the server keeps no state between HTTP requests. */
  readonly baton: null;
  readonly base_url: null;
  readonly results: readonly StreamResult[];
}
