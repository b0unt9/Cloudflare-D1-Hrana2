import { HranaError, type HranaErrorInfo, toErrorInfo } from "../errors";
import type { Batch, BatchCond, BatchResult, StmtResult } from "../hrana/protocol";
import { parseSingleStatement } from "../sql/statement";
import type { TransactionCommand } from "../sql/transaction";
import { type ByteBudget, isResponseTooLarge } from "./byte-budget";
import {
  EMPTY_RESULT,
  type ExecutableStatement,
  fromD1Result,
  noActiveTransaction,
  prepareStatement,
  runAtomically,
  runStatement,
  unclosedTransaction,
  unsupportedCommand,
} from "./statement";
import type { StoredSql } from "./stored-sql";

/** A statement that waits for the `COMMIT` of its transaction. */
interface BufferedStep {
  readonly index: number;
  readonly statement: ExecutableStatement;
  readonly wantRows: boolean;
}

/** A transaction between its `BEGIN` and the step that ends it. */
interface OpenTransaction {
  readonly steps: BufferedStep[];
  /** Whether a step has failed, so that the transaction can no longer be committed. */
  isAborted: boolean;
}

/**
 * Runs the steps of one batch.
 *
 * D1 offers no transactions other than `DB.batch()`, which needs all statements at once. The runner
 * therefore buffers the steps after `BEGIN` and sends them when it reaches `COMMIT`. Until then, it
 * evaluates conditions as if every buffered step had succeeded.
 */
class BatchRunner {
  readonly #results: (StmtResult | null)[];
  readonly #errors: (HranaErrorInfo | null)[];
  #transaction: OpenTransaction | null = null;
  /** Whether the last transaction failed at `COMMIT`, after which clients still send `ROLLBACK`. */
  #hasFailedCommit = false;

  constructor(
    private readonly db: D1Database,
    private readonly batch: Batch,
    private readonly storedSql: StoredSql,
    private readonly budget: ByteBudget,
  ) {
    this.#results = batch.steps.map(() => null);
    this.#errors = batch.steps.map(() => null);
  }

  async run(): Promise<BatchResult> {
    for (const [index, { condition }] of this.batch.steps.entries()) {
      if (condition !== null && !this.#evaluate(condition)) continue;
      try {
        await this.#runStep(index);
      } catch (err) {
        this.#fail(index, err);
      }
    }
    if (this.#transaction !== null) throw unclosedTransaction();
    return { step_results: this.#results, step_errors: this.#errors };
  }

  #evaluate(condition: BatchCond): boolean {
    switch (condition.type) {
      case "ok":
        return (this.#results[condition.step] ?? null) !== null;
      case "error":
        return (this.#errors[condition.step] ?? null) !== null;
      case "not":
        return !this.#evaluate(condition.cond);
      case "and":
        return condition.conds.every((nested) => this.#evaluate(nested));
      case "or":
        return condition.conds.some((nested) => this.#evaluate(nested));
      case "is_autocommit":
        return this.#transaction === null;
    }
  }

  /** Records the failure of a step, which also prevents an open transaction from committing. */
  #fail(index: number, err: unknown): void {
    if (isResponseTooLarge(err)) throw err;
    const info = toErrorInfo(err);
    this.budget.addError(info);
    this.#results[index] = null;
    this.#errors[index] = info;
    if (this.#transaction !== null) this.#transaction.isAborted = true;
  }

  async #runStep(index: number): Promise<void> {
    const step = this.batch.steps[index];
    if (step === undefined) return;
    const { source, args, namedArgs, wantRows } = step.stmt;
    const statement = prepareStatement(
      this.db,
      parseSingleStatement(this.storedSql.resolve(source)),
      args,
      namedArgs,
    );
    if (statement.kind === "transaction") return this.#control(index, statement.command);

    if (this.#transaction === null) {
      this.#results[index] = await runStatement(statement, wantRows, this.budget);
      return;
    }
    if (this.#transaction.isAborted) {
      // SQLite could continue and commit the remaining steps, but DB.batch() is all or nothing.
      throw new HranaError(
        "TX_STATEMENT_NOT_SUPPORTED",
        "The transaction cannot continue after an error; it can only be rolled back",
      );
    }
    this.#transaction.steps.push({ index, statement, wantRows });
    this.#results[index] = EMPTY_RESULT;
  }

  async #control(index: number, command: TransactionCommand): Promise<void> {
    switch (command) {
      case "begin":
        if (this.#transaction !== null) throw unsupportedCommand();
        this.#transaction = { steps: [], isAborted: false };
        this.#hasFailedCommit = false;
        break;
      case "commit":
        if (this.#transaction === null) throw noActiveTransaction(command);
        if (!(await this.#commit(this.#transaction))) return;
        break;
      case "rollback":
        this.#rollBack();
        break;
      default:
        throw unsupportedCommand();
    }
    this.budget.addResult([]);
    this.#results[index] = EMPTY_RESULT;
  }

  /**
   * Runs the buffered steps and records their results.
   *
   * @returns `false` if nothing was committed. The error of an earlier step contains the reason.
   */
  async #commit({ steps, isAborted }: OpenTransaction): Promise<boolean> {
    this.#transaction = null;
    this.#hasFailedCommit = isAborted;
    if (isAborted) return false;

    let results: Awaited<ReturnType<typeof runAtomically>>;
    try {
      results = await runAtomically(
        this.db,
        steps.map(({ statement }) => statement),
      );
    } catch (err) {
      // D1 does not reveal which statement failed. `@libsql/client` stops at the first step without a
      // result, so only an error there reaches the caller. Further errors would become unhandled
      // promise rejections, which terminate a Node.js process.
      for (const { index } of steps) this.#results[index] = null;
      if (steps[0] !== undefined) this.#fail(steps[0].index, err);
      this.#hasFailedCommit = true;
      return false;
    }
    for (const [i, { index, statement, wantRows }] of steps.entries()) {
      const result = results[i];
      try {
        if (result === undefined) throw new Error("D1 returned fewer results than statements");
        this.#results[index] = fromD1Result(statement, result, wantRows, this.budget);
      } catch (err) {
        this.#fail(index, err);
      }
    }
    return true;
  }

  #rollBack(): void {
    if (this.#transaction === null) {
      if (!this.#hasFailedCommit) throw noActiveTransaction("rollback");
      this.#hasFailedCommit = false;
      return;
    }
    const { steps, isAborted } = this.#transaction;
    this.#transaction = null;
    // The steps never ran, so an empty result could be mistaken for that of a query without rows.
    // After an error, they keep it: clients report the first step without a result as the cause.
    if (!isAborted) for (const { index } of steps) this.#results[index] = null;
  }
}

/**
 * Runs a batch, including the transactions in it.
 *
 * @param db - Database to run the batch on.
 * @param batch - Steps with their conditions.
 * @param storedSql - SQL texts that the pipeline has stored.
 * @param budget - Memory limit of the pipeline.
 * @returns Results and errors by step index.
 * @throws {@link HranaError} `INTERACTIVE_TX_NOT_SUPPORTED` if a transaction is still open after the
 * last step, or `RESPONSE_TOO_LARGE` if the results exceed the budget. Errors of single steps are
 * part of the result instead.
 */
export function runBatch(
  db: D1Database,
  batch: Batch,
  storedSql: StoredSql,
  budget: ByteBudget,
): Promise<BatchResult> {
  return new BatchRunner(db, batch, storedSql, budget).run();
}
