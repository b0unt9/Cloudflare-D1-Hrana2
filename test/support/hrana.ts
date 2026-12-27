import { expect } from "vitest";
import type { BatchResult, StmtResult } from "../../src/hrana/protocol";
import { pipeline } from "./requests";

/** Arguments and options of a statement, in the JSON format of the protocol. */
interface StmtOptions {
  readonly args?: readonly object[];
  readonly named_args?: readonly object[];
  readonly want_rows?: boolean;
}

export const int = (value: number | bigint | string) => ({ type: "integer", value: String(value) });
export const text = (value: string) => ({ type: "text", value });
export const float = (value: number) => ({ type: "float", value });

/** Conditions of batch steps. */
export const ok = (step: number) => ({ type: "ok", step });
export const error = (step: number) => ({ type: "error", step });
export const not = (cond: object) => ({ type: "not", cond });
export const IS_AUTOCOMMIT = { type: "is_autocommit" };

/** A step is an SQL text, optionally followed by a condition and by statement options. */
export type Step =
  string | readonly [sql: string, condition?: object | null, options?: StmtOptions];

/** Sends a single `execute` request and returns its result, or throws its error. */
export async function execute(sql: string, options: StmtOptions = {}): Promise<StmtResult> {
  const [result] = await pipeline({ type: "execute", stmt: { sql, ...options } });
  if (result?.type === "error") throw result.error;
  if (result?.response.type !== "execute") throw new Error("Expected an execute response");
  return result.response.result;
}

/** Sends a single `batch` request and returns its result, or throws its error. */
export async function batch(...steps: Step[]): Promise<BatchResult> {
  const [result] = await pipeline({
    type: "batch",
    batch: {
      steps: steps.map((step) => {
        const [sql, condition = null, options = {}] = typeof step === "string" ? [step] : step;
        return { condition, stmt: { sql, ...options } };
      }),
    },
  });
  if (result?.type === "error") throw result.error;
  if (result?.response.type !== "batch") throw new Error("Expected a batch response");
  const { step_results, step_errors } = result.response.result;
  expect(step_results).toHaveLength(steps.length);
  expect(step_errors).toHaveLength(steps.length);
  return result.response.result;
}

/** Sends a single `sequence` request, or throws its error. */
export async function sequence(sql: string): Promise<void> {
  const [result] = await pipeline({ type: "sequence", sql });
  if (result?.type === "error") throw result.error;
}

/** Sends the batch that `@libsql/client` creates for `client.batch(statements)`. */
export function clientBatch(...statements: (string | [string, StmtOptions])[]) {
  const commit = statements.length + 1;
  return batch(
    "BEGIN IMMEDIATE",
    ...statements.map((statement, i): Step => {
      const [sql, options] = typeof statement === "string" ? [statement] : statement;
      return [sql, ok(i), options];
    }),
    ["COMMIT", ok(commit - 1)],
    ["ROLLBACK", not(ok(commit))],
  );
}

/** Summarizes a batch: "ok", the error code, or "-" for each step that did not run. */
export const outcomes = ({ step_results, step_errors }: BatchResult): string[] =>
  step_results.map((result, i) => step_errors[i]?.code ?? (result === null ? "-" : "ok"));
