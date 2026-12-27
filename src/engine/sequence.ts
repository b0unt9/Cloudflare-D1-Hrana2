import { splitStatements } from "../sql/statement";
import { ByteBudget } from "./byte-budget";
import {
  type ExecutableStatement,
  noActiveTransaction,
  prepareStatement,
  runAtomically,
  runStatement,
  unclosedTransaction,
  unsupportedCommand,
} from "./statement";

/**
 * Runs the statements of a script and discards their results.
 *
 * Statements between `BEGIN` and `COMMIT` are buffered and run atomically. All others run one by
 * one, so they stay in effect if a later statement fails.
 *
 * @param db - Database to run the script on.
 * @param sql - Script with any number of statements.
 * @throws {@link HranaError} with the first error, after which the script stops. This is
 * `INTERACTIVE_TX_NOT_SUPPORTED` if a transaction is still open at the end, or
 * `TX_STATEMENT_NOT_SUPPORTED` for savepoints and nested transactions.
 */
export async function runSequence(db: D1Database, sql: string): Promise<void> {
  let transaction: ExecutableStatement[] | null = null;
  for (const statement of splitStatements(sql)) {
    const prepared = prepareStatement(db, statement, [], []);
    if (prepared.kind !== "transaction") {
      if (transaction !== null) transaction.push(prepared);
      // The empty result does not become part of the response, so it does not count towards its size.
      else await runStatement(prepared, false, new ByteBudget());
      continue;
    }
    switch (prepared.command) {
      case "begin":
        if (transaction !== null) throw unsupportedCommand();
        transaction = [];
        break;
      case "commit":
        if (transaction === null) throw noActiveTransaction("commit");
        await runAtomically(db, transaction);
        transaction = null;
        break;
      case "rollback":
        if (transaction === null) throw noActiveTransaction("rollback");
        transaction = null;
        break;
      default:
        throw unsupportedCommand();
    }
  }
  if (transaction !== null) throw unclosedTransaction();
}
