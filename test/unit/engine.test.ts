import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ByteBudget, MAX_RESPONSE_BYTES } from "../../src/engine/byte-budget";
import { fromD1Error } from "../../src/engine/d1-error";
import { runStatement } from "../../src/engine/statement";
import {
  MAX_STORED_SQL_BYTES,
  MAX_TOTAL_STORED_SQL_BYTES,
  StoredSql,
} from "../../src/engine/stored-sql";
import {
  batch,
  clientBatch,
  error,
  execute,
  float,
  IS_AUTOCOMMIT,
  int,
  not,
  ok,
  outcomes,
  sequence,
  text,
} from "../support/hrana";
import { expectHranaError } from "../support/hrana-error";
import { expectError, pipeline, post } from "../support/requests";
import { UNICODE_SAMPLES } from "../support/samples";

const EMPTY = { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };

const cols = (...names: string[]) => names.map((name) => ({ name, decltype: null }));

/** Reads the first column of a query directly from D1. */
const column = async (sql: string) =>
  (await env.DB.prepare(sql).raw<[unknown]>()).map(([value]) => value);
const ids = () => column("SELECT id FROM t ORDER BY id");

/** Counts the D1 calls that execute statements. */
function spyOnD1() {
  const batchCalls = vi.spyOn(env.DB, "batch");
  return { batchCalls, restore: () => batchCalls.mockRestore() };
}

beforeEach(async () => {
  await env.DB.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, data BLOB)");
});

describe("execute", () => {
  it("preserves columns with the same name", async () => {
    expect(await execute("SELECT 1 AS x, 2 AS x")).toEqual({
      cols: cols("x", "x"),
      rows: [[int(1), int(2)]],
      affected_row_count: 0,
      last_insert_rowid: null,
    });
  });

  it("returns no rows for an empty result", async () => {
    const result = await execute("SELECT id, name FROM t");
    expect(result).toMatchObject({ rows: [], affected_row_count: 0, last_insert_rowid: null });
  });

  it("accepts an empty array from raw(), which D1 may return without rows", async () => {
    const d1 = { raw: async () => [] } as unknown as D1PreparedStatement;
    const statement = { kind: "read", isInsert: false, hasReturning: false, d1 } as const;
    expect(await runStatement(statement, true, new ByteBudget())).toEqual(EMPTY);
  });

  it("omits rows and columns if they are not wanted", async () => {
    expect(await execute("SELECT 1", { want_rows: false })).toEqual(EMPTY);
    const sql = "INSERT INTO t (name) VALUES ('a') RETURNING *";
    expect(await execute(sql, { want_rows: false })).toEqual({
      ...EMPTY,
      affected_row_count: 1,
      last_insert_rowid: "1",
    });
  });

  it("reports the effect of writes", async () => {
    const inserted = await execute("INSERT INTO t (name) VALUES ('a'), ('b'), ('c')");
    expect(inserted).toEqual({ ...EMPTY, affected_row_count: 3, last_insert_rowid: "3" });
    const updated = await execute("UPDATE t SET data = 1 WHERE id > 1");
    expect(updated).toEqual({ ...EMPTY, affected_row_count: 2 });
    const deleted = await execute("WITH x AS (SELECT 1 AS id) DELETE FROM t WHERE id IN x");
    expect(deleted).toEqual({ ...EMPTY, affected_row_count: 1 });
    expect(await ids()).toEqual([2, 3]);
  });

  it("does not report a row ID that another statement created", async () => {
    await execute("INSERT INTO t (id) VALUES (7)");
    const ignored = await execute("INSERT OR IGNORE INTO t (id) VALUES (7)");
    expect(ignored).toEqual(EMPTY);
    expect(await execute("DELETE FROM t WHERE id = 404")).toEqual(EMPTY);
    expect(await execute("SELECT 1 AS a")).toMatchObject({ last_insert_rowid: null });
  });

  it("omits a row ID that D1 can only return rounded", async () => {
    const result = await execute("INSERT INTO t (id) VALUES (9223372036854775807)");
    expect(result).toEqual({ ...EMPTY, affected_row_count: 1 });
  });

  it("returns both rows and counts of a write with RETURNING in one call", async () => {
    const result = await execute("INSERT INTO t (name) VALUES ('가'), ('б') RETURNING id, name");
    expect(result).toEqual({
      cols: cols("id", "name"),
      rows: [
        [int(1), text("가")],
        [int(2), text("б")],
      ],
      affected_row_count: 2,
      last_insert_rowid: "2",
    });
    const none = await execute("DELETE FROM t WHERE id = 404 RETURNING id");
    expect(none).toEqual(EMPTY);
  });

  it("runs schema changes, pragmas and EXPLAIN", async () => {
    expect(await execute("CREATE TABLE 표 (a TEXT)")).toEqual(EMPTY);
    expect((await execute("PRAGMA table_info(표)")).rows).toHaveLength(1);
    expect((await execute("EXPLAIN QUERY PLAN SELECT * FROM 표")).rows).toHaveLength(1);
    expect(await execute("DROP TABLE 표")).toEqual(EMPTY);
  });

  it("returns the rows of a query that it does not recognize", async () => {
    // SQLite skips a byte order mark at the start of a token, but the lexer does not.
    expect((await execute("\uFEFFSELECT 5")).rows).toEqual([[int(5)]]);
  });

  it("round-trips every type of value", async () => {
    const args = [
      { type: "null" },
      int(Number.MAX_SAFE_INTEGER),
      int(Number.MIN_SAFE_INTEGER),
      float(1.5),
      { type: "blob", base64: "AID/" },
      { type: "blob", base64: "" },
      ...UNICODE_SAMPLES.map(text),
    ];
    const { rows } = await execute(`SELECT ${args.map(() => "?").join()}`, { args });
    expect(rows).toEqual([args]);
  });

  it("binds integers with their storage class", async () => {
    const { rows } = await execute("SELECT typeof(?1), ?1 / ?2, typeof(?3), ?3 / ?2", {
      args: [int(5), int(2), float(5)],
    });
    expect(rows).toEqual([[text("integer"), int(2), text("real"), float(2.5)]]);
  });

  it("binds named arguments", async () => {
    const { rows } = await execute("SELECT :이름 || @b || ? || :이름", {
      args: [text("-")],
      named_args: [
        { name: "이름", value: text("가") },
        { name: "@b", value: text("ج") },
      ],
    });
    expect(rows).toEqual([[text("가ج-가")]]);
  });

  it.each([
    ["", "SQL_NO_STATEMENT"],
    ["-- 주석", "SQL_NO_STATEMENT"],
    ["SELECT 1; SELECT 2", "SQL_MANY_STATEMENTS"],
    ["SELECT 1\0", "SQL_PARSE_ERROR"],
    ["BEGIN 5", "SQL_PARSE_ERROR"],
    ["SELECT ?", "ARGS_INVALID"],
    ["BEGIN", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["COMMIT", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["END", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["ROLLBACK", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["SAVEPOINT a", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["RELEASE a", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["ROLLBACK TO a", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["SELEC 1", "SQLITE_ERROR"],
    ["SELECT * FROM missing", "SQLITE_ERROR"],
    [`SELECT '${"x".repeat(100_000)}'`, "SQLITE_TOOBIG"],
  ])("rejects %j with %s", async (sql, code) => {
    await expect(execute(sql)).rejects.toEqual({ code, message: expect.any(String) });
  });

  it("rejects an integer outside of the 53-bit range", async () => {
    await expect(execute("SELECT ?", { args: [int(2n ** 53n)] })).rejects.toMatchObject({
      code: "INTEGER_OVERFLOW",
    });
  });

  it("reports the extended code and the plain message of a SQLite error", async () => {
    await execute("INSERT INTO t (name) VALUES ('a')");
    await expect(execute("INSERT INTO t (name) VALUES ('a')")).rejects.toEqual({
      code: "SQLITE_CONSTRAINT_UNIQUE",
      message: "UNIQUE constraint failed: t.name",
    });
    await expect(execute("SELECT 1 +")).rejects.toEqual({
      code: "SQLITE_ERROR",
      message: "incomplete input",
    });
  });
});

describe("fromD1Error", () => {
  it.each([
    [
      "D1_ERROR: UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT",
      "SQLITE_CONSTRAINT",
      "UNIQUE constraint failed: t.a",
    ],
    [
      "D1_ERROR: UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
      "SQLITE_CONSTRAINT_UNIQUE",
      "UNIQUE constraint failed: t.a",
    ],
    [
      'D1_ERROR: near "표\n": syntax error at offset 12: SQLITE_ERROR',
      "SQLITE_ERROR",
      'near "표\n": syntax error',
    ],
    ["no such table: SQLITE_X: SQLITE_ERROR", "SQLITE_ERROR", "no such table: SQLITE_X"],
  ])("converts %j", (message, code, expected) => {
    expect(fromD1Error(new Error(message))).toMatchObject({ code, message: expected });
  });

  it("logs and reports errors without a SQLite code", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(fromD1Error(new Error("D1_ERROR: D1 DB is overloaded."))).toMatchObject({
      code: "INTERNAL_ERROR",
      message: "D1 DB is overloaded.",
    });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe("batch without a transaction", () => {
  it("runs each step on its own and continues after an error", async () => {
    const result = await batch(
      "INSERT INTO t (id) VALUES (1)",
      "INSERT INTO t (id) VALUES (1)",
      ["INSERT INTO t (id) VALUES (2)", error(1)],
      ["INSERT INTO t (id) VALUES (3)", ok(1)],
      ["SELECT 1 AS x, 2 AS x", { type: "and", conds: [ok(0), not(ok(1)), IS_AUTOCOMMIT] }],
      ["SELECT 1", { type: "or", conds: [] }],
      ["SELECT 1", ok(99)],
    );
    expect(outcomes(result)).toEqual([
      "ok",
      "SQLITE_CONSTRAINT_PRIMARYKEY",
      "ok",
      "-",
      "ok",
      "-",
      "-",
    ]);
    expect(result.step_results[4]?.cols).toEqual(cols("x", "x"));
    expect(await ids()).toEqual([1, 2]);
  });

  it("accepts a batch without steps", async () => {
    expect(await batch()).toEqual({ step_results: [], step_errors: [] });
  });

  it.each([
    ["COMMIT", "SQLITE_ERROR"],
    ["ROLLBACK", "SQLITE_ERROR"],
    ["SAVEPOINT a", "TX_STATEMENT_NOT_SUPPORTED"],
    ["RELEASE a", "TX_STATEMENT_NOT_SUPPORTED"],
    ["ROLLBACK TO a", "TX_STATEMENT_NOT_SUPPORTED"],
    ["SELECT 1; SELECT 2", "SQL_MANY_STATEMENTS"],
    ["", "SQL_NO_STATEMENT"],
  ])("fails the step %j with %s", async (sql, code) => {
    expect(outcomes(await batch(sql, "SELECT 1"))).toEqual([code, "ok"]);
  });
});

describe("batch with a transaction", () => {
  it("commits with a single D1 call and fills in all results", async () => {
    const { batchCalls, restore } = spyOnD1();
    const result = await clientBatch(
      ["INSERT INTO t (name) VALUES (?)", { args: [text("하나")] }],
      "INSERT INTO t (name) VALUES ('два') RETURNING id, name",
      "SELECT name, data FROM t ORDER BY id",
      "SELECT id FROM t WHERE 0",
      ["SELECT id FROM t", { want_rows: false }],
      "DELETE FROM t WHERE id = 1",
    );
    expect(batchCalls).toHaveBeenCalledOnce();
    restore();
    expect(result.step_errors.every((err) => err === null)).toBe(true);
    expect(result.step_results).toEqual([
      EMPTY,
      { ...EMPTY, affected_row_count: 1, last_insert_rowid: "1" },
      {
        cols: cols("id", "name"),
        rows: [[int(2), text("два")]],
        affected_row_count: 1,
        last_insert_rowid: "2",
      },
      {
        ...EMPTY,
        cols: cols("name", "data"),
        rows: [
          [text("하나"), { type: "null" }],
          [text("два"), { type: "null" }],
        ],
      },
      EMPTY,
      EMPTY,
      { ...EMPTY, affected_row_count: 1 },
      EMPTY,
      null,
    ]);
    expect(await ids()).toEqual([2]);
  });

  it("merges columns with the same name, as DB.batch() returns objects", async () => {
    const result = await clientBatch("SELECT 1 AS x, 2 AS x");
    expect(result.step_results[1]).toMatchObject({ cols: cols("x"), rows: [[int(2)]] });
  });

  it("returns blobs", async () => {
    const result = await clientBatch("SELECT x'0080ff' AS b");
    expect(result.step_results[1]?.rows).toEqual([[{ type: "blob", base64: "AID/" }]]);
  });

  it("rolls everything back when D1 reports an error at COMMIT", async () => {
    const result = await clientBatch(
      "INSERT INTO t (id) VALUES (1)",
      "INSERT INTO t (id) VALUES (1)",
      "SELECT 1",
    );
    const code = "SQLITE_CONSTRAINT_PRIMARYKEY";
    // D1 does not tell which statement failed, so the first one reports the error.
    expect(outcomes(result)).toEqual(["ok", code, "-", "-", "-", "ok"]);
    expect(result.step_results).toEqual([EMPTY, null, null, null, null, EMPTY]);
    expect(await ids()).toEqual([]);
  });

  it("skips an unconditional COMMIT that failed", async () => {
    const result = await batch("BEGIN", "SELEC 1", "COMMIT", "ROLLBACK", "SELECT 1", "ROLLBACK");
    expect(outcomes(result)).toEqual([
      "ok",
      "SQLITE_ERROR",
      "-",
      // Only one ROLLBACK belongs to the failed transaction.
      "ok",
      "ok",
      "SQLITE_ERROR",
    ]);
  });

  it("does not call D1 if a step fails before COMMIT", async () => {
    const { batchCalls, restore } = spyOnD1();
    const result = await clientBatch(
      "INSERT INTO t (id) VALUES (1)",
      "INSERT INTO t (id) VALUES (?)",
      "INSERT INTO t (id) VALUES (3)",
    );
    expect(outcomes(result)).toEqual(["ok", "ok", "ARGS_INVALID", "-", "-", "ok"]);
    expect(result.step_results[1]).toEqual(EMPTY);
    expect(batchCalls).not.toHaveBeenCalled();
    restore();
    expect(await ids()).toEqual([]);
  });

  it("rejects steps that would recover from an error", async () => {
    const result = await batch(
      "BEGIN",
      "INSERT INTO t (id) VALUES (1)",
      "SELECT ?",
      ["INSERT INTO t (id) VALUES (2)", error(2)],
      "COMMIT",
      ["ROLLBACK", not(ok(4))],
      ["INSERT INTO t (id) VALUES (3)", IS_AUTOCOMMIT],
    );
    expect(outcomes(result)).toEqual([
      "ok",
      "ok",
      "ARGS_INVALID",
      "TX_STATEMENT_NOT_SUPPORTED",
      "-",
      "ok",
      "ok",
    ]);
    expect(await ids()).toEqual([3]);
  });

  it("discards the statements before ROLLBACK", async () => {
    const { batchCalls, restore } = spyOnD1();
    const result = await batch(
      "BEGIN",
      "INSERT INTO t (id) VALUES (1)",
      ["SELECT 1", not(IS_AUTOCOMMIT)],
      "ROLLBACK",
      ["INSERT INTO t (id) VALUES (2)", IS_AUTOCOMMIT],
      ["SELECT 1", ok(1)],
    );
    expect(outcomes(result)).toEqual(["ok", "-", "-", "ok", "ok", "-"]);
    expect(batchCalls).not.toHaveBeenCalled();
    restore();
    expect(await ids()).toEqual([2]);
  });

  it("runs several transactions and an empty one", async () => {
    const result = await batch(
      "BEGIN",
      "COMMIT",
      "BEGIN DEFERRED",
      "INSERT INTO t (id) VALUES (1)",
      "END TRANSACTION",
      "BEGIN EXCLUSIVE",
      "INSERT INTO t (id) VALUES (1)",
      "COMMIT",
      "BEGIN",
      "INSERT INTO t (id) VALUES (2)",
      "COMMIT",
    );
    const failed = "SQLITE_CONSTRAINT_PRIMARYKEY";
    expect(outcomes(result)).toEqual([
      ...["ok", "ok"],
      ...["ok", "ok", "ok"],
      ...["ok", failed, "-"],
      ...["ok", "ok", "ok"],
    ]);
    expect(await ids()).toEqual([1, 2]);
  });

  it.each([
    [["BEGIN", "INSERT INTO t (id) VALUES (1)"]],
    [["BEGIN"]],
    [["BEGIN", "SELECT ?"]],
    [["BEGIN", "SELECT 1", "COMMIT", "BEGIN", "INSERT INTO t (id) VALUES (1)"]],
  ])("fails as a whole if a transaction stays open in %j", async (steps) => {
    await expect(batch(...steps)).rejects.toEqual({
      code: "INTERACTIVE_TX_NOT_SUPPORTED",
      message: expect.any(String),
    });
    expect(await ids()).toEqual([]);
  });

  it.each(["SAVEPOINT a", "RELEASE a", "ROLLBACK TO a", "BEGIN"])(
    "aborts the transaction at %j",
    async (sql) => {
      const result = await clientBatch("INSERT INTO t (id) VALUES (1)", sql);
      expect(outcomes(result)).toEqual(["ok", "ok", "TX_STATEMENT_NOT_SUPPORTED", "-", "ok"]);
      expect(await ids()).toEqual([]);
    },
  );

  it("sees schema changes within the transaction", async () => {
    const result = await clientBatch(
      "CREATE TABLE u (a)",
      "INSERT INTO u VALUES (1)",
      "SELECT a FROM u",
    );
    expect(result.step_results[3]?.rows).toEqual([[int(1)]]);
  });
});

describe("sequence", () => {
  it.each(["", " ;; -- 주석만\n", "/* تعليق */"])("accepts the empty script %j", async (sql) => {
    await expect(sequence(sql)).resolves.toBeUndefined();
  });

  it("runs statements one by one until one fails", async () => {
    const sql = `
      INSERT INTO t (id, name) VALUES (1, 'a;b'); -- c;
      SELECT * FROM t;
      INSERT INTO t (id) VALUES (1);
      INSERT INTO t (id) VALUES (2);
    `;
    await expect(sequence(sql)).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" });
    expect(await column("SELECT name FROM t")).toEqual(["a;b"]);
  });

  it("creates triggers", async () => {
    await sequence(`
      CREATE TABLE log (id);
      CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); SELECT 1; END;
      INSERT INTO t (id) VALUES (7);
    `);
    expect(await column("SELECT id FROM log")).toEqual([7]);
  });

  it("commits a transaction with a single D1 call", async () => {
    const { batchCalls, restore } = spyOnD1();
    await sequence(`
      INSERT INTO t (id) VALUES (1);
      BEGIN; INSERT INTO t (id) VALUES (2); INSERT INTO t (id) VALUES (3); COMMIT;
      BEGIN; END;
    `);
    expect(batchCalls).toHaveBeenCalledOnce();
    restore();
    expect(await ids()).toEqual([1, 2, 3]);
  });

  it("rolls a failed transaction back and stops", async () => {
    const sql = `
      INSERT INTO t (id) VALUES (1);
      BEGIN; INSERT INTO t (id) VALUES (2); INSERT INTO t (id) VALUES (1); COMMIT;
      INSERT INTO t (id) VALUES (3);
    `;
    await expect(sequence(sql)).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_PRIMARYKEY" });
    expect(await ids()).toEqual([1]);
  });

  it("discards the statements before ROLLBACK", async () => {
    await sequence(`
      BEGIN; INSERT INTO t (id) VALUES (1); ROLLBACK;
      INSERT INTO t (id) VALUES (2);
    `);
    expect(await ids()).toEqual([2]);
  });

  it.each([
    ["BEGIN; INSERT INTO t (id) VALUES (1)", "INTERACTIVE_TX_NOT_SUPPORTED"],
    ["BEGIN; INSERT INTO t (id) VALUES (1); SAVEPOINT a; COMMIT", "TX_STATEMENT_NOT_SUPPORTED"],
    ["BEGIN; INSERT INTO t (id) VALUES (1); BEGIN; COMMIT", "TX_STATEMENT_NOT_SUPPORTED"],
    ["BEGIN; INSERT INTO t (id) VALUES (1); SELECT ?; COMMIT", "ARGS_INVALID"],
    ["COMMIT; INSERT INTO t (id) VALUES (1)", "SQLITE_ERROR"],
    ["ROLLBACK; INSERT INTO t (id) VALUES (1)", "SQLITE_ERROR"],
    ["INSERT INTO t (id) VALUES (1);\0", "SQL_PARSE_ERROR"],
  ])("rejects %j without any effect", async (sql, code) => {
    await expect(sequence(sql)).rejects.toMatchObject({ code });
    expect(await ids()).toEqual([]);
  });
});

describe("pipeline", () => {
  const codes = (results: Awaited<ReturnType<typeof pipeline>>) =>
    results.map((result) => (result.type === "ok" ? result.response.type : result.error.code));

  it("continues after an error", async () => {
    const results = await pipeline(
      { type: "execute", stmt: { sql: "SELEC" } },
      { type: "execute", stmt: { sql: "SELECT 1" } },
    );
    expect(codes(results)).toEqual(["SQLITE_ERROR", "execute"]);
  });

  it("stores SQL texts until they are closed", async () => {
    const results = await pipeline(
      { type: "store_sql", sql_id: 1, sql: "SELECT '안녕' AS a" },
      { type: "execute", stmt: { sql_id: 1 } },
      { type: "batch", batch: { steps: [{ stmt: { sql_id: 1 } }] } },
      { type: "sequence", sql_id: 1 },
      { type: "store_sql", sql_id: 1, sql: "SELECT 2" },
      { type: "close_sql", sql_id: 1 },
      { type: "execute", stmt: { sql_id: 1 } },
      { type: "close_sql", sql_id: 1 },
      { type: "store_sql", sql_id: 1, sql: "SELECT 2" },
    );
    expect(codes(results)).toEqual([
      "store_sql",
      "execute",
      "batch",
      "sequence",
      "PROTOCOL_ERROR",
      "close_sql",
      "STORED_SQL_NOT_FOUND",
      "close_sql",
      "store_sql",
    ]);
  });

  it("does not keep stored SQL texts for the next request", async () => {
    await pipeline({ type: "store_sql", sql_id: 1, sql: "SELECT 1" });
    const results = await pipeline({ type: "sequence", sql_id: 1 });
    expect(codes(results)).toEqual(["STORED_SQL_NOT_FOUND"]);
  });

  it("limits the size of a stored SQL text", async () => {
    const results = await pipeline(
      { type: "store_sql", sql_id: 1, sql: "x".repeat(MAX_STORED_SQL_BYTES) },
      { type: "store_sql", sql_id: 2, sql: "한".repeat(MAX_STORED_SQL_BYTES / 2) },
      { type: "execute", stmt: { sql_id: 2 } },
    );
    expect(codes(results)).toEqual(["store_sql", "STORED_SQL_TOO_LARGE", "STORED_SQL_NOT_FOUND"]);
  });

  it("rejects requests after close", async () => {
    const results = await pipeline(
      { type: "close" },
      { type: "sequence", sql: "DROP TABLE t" },
      { type: "close" },
    );
    expect(codes(results)).toEqual(["close", "STREAM_CLOSED", "STREAM_CLOSED"]);
    expect(await ids()).toEqual([]);
  });

  it("does not support describe", async () => {
    const results = await pipeline({ type: "describe", sql: "SELECT 1" });
    expect(codes(results)).toEqual(["DESCRIBE_NOT_SUPPORTED"]);
  });
});

describe("StoredSql", () => {
  it("limits the total size and releases it again", async () => {
    const stored = new StoredSql();
    const sql = "x".repeat(MAX_STORED_SQL_BYTES);
    const count = Math.floor(MAX_TOTAL_STORED_SQL_BYTES / MAX_STORED_SQL_BYTES);
    for (let i = 0; i < count; i++) stored.store(i, sql);
    await expectHranaError(() => stored.store(count, sql), "STORED_SQL_TOO_LARGE");
    stored.close(0);
    stored.store(count, sql);
    expect(stored.resolve({ sqlId: count })).toBe(sql);
  });
});

describe("response size", () => {
  /** Produces about 1 MB of text. */
  const LARGE = "SELECT hex(zeroblob(500000)) AS a";
  const megabytes = (count: number) =>
    Array.from({ length: count }, () => ({ type: "execute", stmt: { sql: LARGE } }));

  it("accepts results just below the limit", async () => {
    const res = await post(JSON.stringify({ requests: megabytes(16) }));
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBeLessThan(MAX_RESPONSE_BYTES);
  });

  it("fails the request if all results together exceed the limit", async () => {
    const res = await post(JSON.stringify({ requests: megabytes(17) }));
    await expectError(res, 500, "RESPONSE_TOO_LARGE");
  });

  it("also counts the steps of a batch", async () => {
    const steps = Array.from({ length: 17 }, () => ({ stmt: { sql: LARGE } }));
    const wrapped = [{ stmt: { sql: "BEGIN" } }, ...steps, { stmt: { sql: "COMMIT" } }];
    for (const batchSteps of [steps, wrapped]) {
      const requests = [{ type: "batch", batch: { steps: batchSteps } }];
      const res = await post(JSON.stringify({ requests }));
      await expectError(res, 500, "RESPONSE_TOO_LARGE");
    }
  });

  it("counts column names and error messages", async () => {
    const name = "x".repeat(90_000);
    for (const sql of [`SELECT 1 AS ${name}`, `SELECT * FROM ${name}`]) {
      const execute = { type: "execute", stmt: { sql_id: 1 } };
      const requests = [{ type: "store_sql", sql_id: 1, sql }, ...Array(200).fill(execute)];
      const res = await post(JSON.stringify({ requests }));
      await expectError(res, 500, "RESPONSE_TOO_LARGE");
    }
  });
});
