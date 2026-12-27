import { HranaError, toErrorInfo } from "../errors";
import type {
  PipelineReqBody,
  PipelineRespBody,
  Stmt,
  StmtResult,
  StreamRequest,
  StreamResponse,
  StreamResult,
} from "../hrana/protocol";
import { parseSingleStatement } from "../sql/statement";
import { runBatch } from "./batch";
import { ByteBudget, isResponseTooLarge } from "./byte-budget";
import { runSequence } from "./sequence";
import { prepareStatement, runStatement } from "./statement";
import { StoredSql } from "./stored-sql";

/** State of one pipeline, which ends with its HTTP request. */
interface Stream {
  readonly db: D1Database;
  readonly storedSql: StoredSql;
  readonly budget: ByteBudget;
  isClosed: boolean;
}

async function execute({ db, storedSql, budget }: Stream, stmt: Stmt): Promise<StmtResult> {
  const statement = prepareStatement(
    db,
    parseSingleStatement(storedSql.resolve(stmt.source)),
    stmt.args,
    stmt.namedArgs,
  );
  if (statement.kind === "transaction") {
    throw new HranaError(
      "INTERACTIVE_TX_NOT_SUPPORTED",
      "Transactions are only supported within a single batch or sequence request",
    );
  }
  return runStatement(statement, stmt.wantRows, budget);
}

async function handle(stream: Stream, req: StreamRequest): Promise<StreamResponse> {
  if (stream.isClosed) throw new HranaError("STREAM_CLOSED", "The stream is closed");
  const { db, storedSql, budget } = stream;
  switch (req.type) {
    case "execute":
      return { type: req.type, result: await execute(stream, req.stmt) };
    case "batch":
      return { type: req.type, result: await runBatch(db, req.batch, storedSql, budget) };
    case "sequence":
      await runSequence(db, storedSql.resolve(req.source));
      break;
    case "describe":
      throw new HranaError(
        "DESCRIBE_NOT_SUPPORTED",
        "D1 cannot describe a statement without executing it",
      );
    case "store_sql":
      storedSql.store(req.sqlId, req.sql);
      break;
    case "close_sql":
      storedSql.close(req.sqlId);
      break;
    case "close":
      stream.isClosed = true;
      break;
  }
  return { type: req.type };
}

/**
 * Executes the requests of a pipeline in order.
 *
 * @param db - Database to run the requests on.
 * @param body - Validated request body.
 * @param budget - Memory limit of all results together.
 * @returns The response body with one result per request. The baton is always `null`, because the
 * server is stateless.
 * @throws {@link HranaError} `BATON_INVALID` if the request contains a baton, or
 * `RESPONSE_TOO_LARGE` if the results exceed the budget. Statements that have already run stay in
 * effect. All other errors are part of the response.
 */
export async function executePipeline(
  db: D1Database,
  { baton, requests }: PipelineReqBody,
  budget: ByteBudget = new ByteBudget(),
): Promise<PipelineRespBody> {
  if (baton !== null) {
    throw new HranaError("BATON_INVALID", "The server is stateless and does not issue batons");
  }
  const stream: Stream = { db, storedSql: new StoredSql(), budget, isClosed: false };
  const results: StreamResult[] = [];
  for (const req of requests) {
    try {
      results.push({ type: "ok", response: await handle(stream, req) });
    } catch (err) {
      if (isResponseTooLarge(err)) throw err;
      const error = toErrorInfo(err);
      budget.addError(error);
      results.push({ type: "error", error });
    }
  }
  return { baton: null, base_url: null, results };
}
