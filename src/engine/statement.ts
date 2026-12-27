import { HranaError } from "../errors";
import type { NamedArg, SqlArg, StmtResult, Value } from "../hrana/protocol";
import { encodeValue } from "../hrana/value";
import { bindParameters } from "../sql/binder";
import { classifyStatement, type StatementClass } from "../sql/classify";
import type { SqlStatement } from "../sql/statement";
import { parseTransactionCommand, type TransactionCommand } from "../sql/transaction";
import type { ByteBudget } from "./byte-budget";
import { fromD1Error } from "./d1-error";

/** A statement with its arguments that D1 can run. */
export interface ExecutableStatement extends StatementClass {
  readonly d1: D1PreparedStatement;
}

/** A statement that has passed all checks. */
export type PreparedStatement =
  /** Transaction control, which D1 cannot run. */
  { readonly kind: "transaction"; readonly command: TransactionCommand } | ExecutableStatement;

/** Result of a statement that returns no rows and changes none. */
export const EMPTY_RESULT: StmtResult = {
  cols: [],
  rows: [],
  affected_row_count: 0,
  last_insert_rowid: null,
};

/**
 * Checks and binds a single statement without running it.
 *
 * @param db - Database that will run the statement.
 * @param statement - Statement to prepare.
 * @param args - Positional arguments.
 * @param namedArgs - Named arguments. The prefix of their names is optional.
 * @returns The transaction command, or the bound statement with its class.
 * @throws {@link HranaError} `ARGS_INVALID`, `INTEGER_OVERFLOW` or `SQL_PARSE_ERROR` if the
 * statement and its arguments do not match or are malformed.
 */
export function prepareStatement(
  db: D1Database,
  statement: SqlStatement,
  args: readonly SqlArg[],
  namedArgs: readonly NamedArg[],
): PreparedStatement {
  const { sql, params } = bindParameters(statement, args, namedArgs);
  const command = parseTransactionCommand(statement);
  if (command !== null) return { kind: "transaction", command };
  return { ...classifyStatement(statement), d1: db.prepare(sql).bind(...params) };
}

function encodeResult(
  columnNames: readonly string[],
  rows: Iterable<readonly unknown[]>,
  budget: ByteBudget,
): Pick<StmtResult, "cols" | "rows"> {
  budget.addResult(columnNames);
  const encoded: Value[][] = [];
  for (const row of rows) {
    encoded.push(
      row.map((cell) => {
        const value = encodeValue(cell);
        budget.addValue(value);
        return value;
      }),
    );
  }
  return { cols: columnNames.map((name) => ({ name, decltype: null })), rows: encoded };
}

/**
 * Converts a result whose rows are objects, as returned by `run()`, `all()` and `DB.batch()`.
 *
 * Column names are the keys of the first row. Columns with the same name are therefore merged, and
 * the names are unknown if there are no rows.
 *
 * @param statement - Statement that produced the result.
 * @param result - Result with its metadata.
 * @param wantRows - Whether the client asked for the rows.
 * @param budget - Memory limit of the pipeline.
 * @returns The Hrana result.
 * @throws {@link HranaError} `RESPONSE_TOO_LARGE` if the result exceeds the budget, or
 * `FLOAT_NOT_FINITE` if it contains a number that JSON cannot represent.
 */
export function fromD1Result(
  statement: StatementClass,
  result: D1Result<Record<string, unknown>>,
  wantRows: boolean,
  budget: ByteBudget,
): StmtResult {
  const objects = wantRows ? result.results : [];
  const columnNames = Object.keys(objects[0] ?? {});
  const rows = objects.map((row) => columnNames.map((name) => row[name]));
  return { ...encodeResult(columnNames, rows, budget), ...readCounts(statement, result.meta) };
}

/**
 * Reads the effect of a statement.
 *
 * D1 reports the last row ID of its connection after every statement, even if another client
 * inserted that row. It only belongs to the statement if that inserted something.
 */
function readCounts(
  { kind, isInsert }: StatementClass,
  meta: D1Meta,
): Pick<StmtResult, "affected_row_count" | "last_insert_rowid"> {
  if (kind !== "write") return { affected_row_count: 0, last_insert_rowid: null };
  // D1 returns row IDs as numbers, so a larger one is already rounded to that of another row.
  const hasRowid = isInsert && meta.changes > 0 && Number.isSafeInteger(meta.last_row_id);
  return {
    affected_row_count: meta.changes,
    last_insert_rowid: hasRowid ? String(meta.last_row_id) : null,
  };
}

/** Awaits a D1 call and converts its error. */
async function callD1<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    throw fromD1Error(err);
  }
}

/**
 * Runs a statement outside of a transaction with a single D1 call.
 *
 * @param statement - Statement to run.
 * @param wantRows - Whether to return the rows that the statement produces.
 * @param budget - Memory limit of the pipeline.
 * @returns The result.
 * @throws {@link HranaError} with a `SQLITE_*` code if SQLite reports an error, or any error of
 * {@link fromD1Result}. A write stays in effect if only its result cannot be returned.
 */
export async function runStatement(
  statement: ExecutableStatement,
  wantRows: boolean,
  budget: ByteBudget,
): Promise<StmtResult> {
  const { d1, kind, hasReturning } = statement;
  if (kind === "write" || !wantRows) {
    const result = await callD1(wantRows && hasReturning ? d1.all() : d1.run());
    return fromD1Result(statement, result, wantRows, budget);
  }
  // Only raw() preserves columns with the same name. Statements of an unknown kind take this path as
  // well, so that none of their rows can get lost.
  const raw = await callD1(d1.raw<unknown[]>({ columnNames: true }));
  // D1 may return either only the column names or nothing at all if there are no rows.
  const [columnNames = []] = raw as string[][];
  return { ...EMPTY_RESULT, ...encodeResult(columnNames, raw.slice(1), budget) };
}

/**
 * Runs statements atomically with a single D1 call.
 *
 * @param db - Database to run the statements on.
 * @param statements - Statements in order. If there are none, D1 is not called.
 * @returns One result per statement.
 * @throws {@link HranaError} with a `SQLITE_*` code if any statement fails. D1 has then rolled back
 * all of them, and does not report which one failed.
 */
export async function runAtomically(
  db: D1Database,
  statements: readonly ExecutableStatement[],
): Promise<D1Result<Record<string, unknown>>[]> {
  if (statements.length === 0) return [];
  return callD1(db.batch<Record<string, unknown>>(statements.map(({ d1 }) => d1)));
}

/**
 * Creates the error for a transaction that its request does not close.
 *
 * @returns An `INTERACTIVE_TX_NOT_SUPPORTED` error for the caller to throw.
 */
export function unclosedTransaction(): HranaError {
  return new HranaError(
    "INTERACTIVE_TX_NOT_SUPPORTED",
    "A transaction must begin and end in the same request; none of its statements were executed",
  );
}

/**
 * Creates the error that SQLite reports for `COMMIT` or `ROLLBACK` outside of a transaction.
 *
 * @param command - The command that failed.
 * @returns A `SQLITE_ERROR` for the caller to throw.
 */
export function noActiveTransaction(command: "commit" | "rollback"): HranaError {
  return new HranaError("SQLITE_ERROR", `cannot ${command} - no transaction is active`);
}

/**
 * Creates the error for a savepoint or a nested `BEGIN`.
 *
 * @returns A `TX_STATEMENT_NOT_SUPPORTED` error for the caller to throw.
 */
export function unsupportedCommand(): HranaError {
  return new HranaError(
    "TX_STATEMENT_NOT_SUPPORTED",
    "D1 supports neither savepoints nor nested transactions",
  );
}
