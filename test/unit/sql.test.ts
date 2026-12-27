import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { NamedArg, SqlArg } from "../../src/hrana/protocol";
import { bindParameters } from "../../src/sql/binder";
import { classifyStatement } from "../../src/sql/classify";
import { tokenize as generateTokens, type TokenKind } from "../../src/sql/lexer";
import { parseSingleStatement, splitStatements } from "../../src/sql/statement";
import { parseTransactionCommand } from "../../src/sql/transaction";
import { expectHranaError } from "../support/hrana-error";
import { UNICODE_SAMPLES } from "../support/samples";

const tokenize = (sql: string) => [...generateTokens(sql)];

/** Tokens other than whitespace, as `[kind, text]` pairs. */
const lex = (sql: string) =>
  tokenize(sql)
    .filter((token) => token.kind !== "space")
    .map((token) => [token.kind, token.text]);

describe("tokenize", () => {
  it.each<[string, TokenKind]>([
    ["'it''s'", "string"],
    ["'안녕; -- 🌍 مرحبا'", "string"],
    ["'שלום ''עולם'''", "string"],
    ["'日本語; 中文 e\u0301 👩‍👩‍👧'", "string"],
    ['"a""b"', "quoted"],
    ["`a``b`", "quoted"],
    ["[a;'b]", "quoted"],
    ['"표 🌍"', "quoted"],
    ["таблица", "word"],
    ["用户_1$", "word"],
    ["é", "word"],
    ["👩‍👩‍👧", "word"],
    ["x'0aFF'", "blob"],
    ["X''", "blob"],
    ["1_000.5e-3", "number"],
    [".5", "number"],
    ["0xFF", "number"],
    ["?", "variable"],
    ["?12", "variable"],
    [":имя", "variable"],
    ["@名前", "variable"],
    ["$اسم", "variable"],
    ["$ns::name(a;b)", "variable"],
    ["-- 注释; '", "comment"],
    ["/* تعليق ; ' */", "comment"],
    ["/* open", "comment"],
    ["->>", "punct"],
    ["'open", "illegal"],
    ["'even''''", "illegal"],
    ["[open", "illegal"],
    ["x'abc'", "illegal"],
    ["x'zz'", "illegal"],
    ["12ab", "illegal"],
    ["\v", "illegal"],
    ["!", "illegal"],
    [":", "illegal"],
  ])("reads %j as a single %s token", (sql, kind) => {
    expect(tokenize(sql).map((token) => [token.kind, token.text])).toEqual([[kind, sql]]);
  });

  it("covers the input without gaps", () => {
    const sql = "SELECT\t'é''',\f:a/**/+x'00'--c\n;[한]\v 🌍 \v!\uFEFF1";
    const tokens = tokenize(sql);
    expect(tokens.map((token) => token.text).join("")).toBe(sql);
    let offset = 0;
    for (const token of tokens) {
      expect(token.start).toBe(offset);
      offset += token.text.length;
    }
  });

  it("does not close a block comment with the characters that open it", () => {
    expect(lex("/*/ DELETE */ 1")).toEqual([
      ["comment", "/*/ DELETE */"],
      ["number", "1"],
    ]);
  });

  it("reads a comment opener at the end of the input as two operators", () => {
    expect(lex("/*")).toEqual([
      ["punct", "/"],
      ["punct", "*"],
    ]);
  });

  it("treats only space, tab, line feed, form feed and carriage return as whitespace", () => {
    expect(tokenize(" \t\n\f\r").map((token) => token.kind)).toEqual(["space"]);
    expect(lex("a\vb")).toEqual([
      ["word", "a"],
      ["illegal", "\v"],
      ["word", "b"],
    ]);
    expect(lex("a\u00a0b")).toEqual([["word", "a\u00a0b"]]);
    expect(lex("\uFEFFa")).toEqual([["word", "\uFEFFa"]]);
  });

  it("folds only ASCII letters in keywords", () => {
    expect(tokenize("select")[0]?.keyword).toBe("SELECT");
    expect(tokenize("inſert")[0]?.keyword).not.toBe("INSERT");
  });
});

const split = (sql: string) => [...splitStatements(sql)].map(({ sql: text }) => text);

describe("splitStatements", () => {
  it.each<[string, string[]]>([
    ["", []],
    [" ;; /* a */ ; -- b", []],
    ["SELECT 1; -- done", ["SELECT 1"]],
    ["/* a */ SELECT 1 /* b */ ; SELECT 2", ["SELECT 1 /* b */ ", "SELECT 2"]],
    [
      "SELECT 'a;b', \"c;d\", `e;f`, [g;h]; SELECT 2",
      ["SELECT 'a;b', \"c;d\", `e;f`, [g;h]", "SELECT 2"],
    ],
    ["SELECT x'3b'; SELECT X'3B3b'", ["SELECT x'3b'", "SELECT X'3B3b'"]],
    [
      "SELECT '한국어; 🌍' -- ;\n; SELECT 'שלום;'",
      ["SELECT '한국어; 🌍' -- ;\n", "SELECT 'שלום;'"],
    ],
    ["SELECT $a(b;c); SELECT 2", ["SELECT $a(b;c)", "SELECT 2"]],
  ])("splits %j", (sql, expected) => {
    expect(split(sql)).toEqual(expected);
  });

  it.each([
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 2 END; DELETE FROM t; END",
    "CREATE TEMP TRIGGER begin AFTER INSERT ON t WHEN 1 BEGIN SELECT 1; END",
    "EXPLAIN QUERY PLAN CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; /* c */ END",
  ])("keeps the trigger body together in %j", (trigger) => {
    expect(split(`${trigger}; SELECT 1`)).toEqual([trigger, "SELECT 1"]);
  });

  it("reads statements on demand", () => {
    const statements = splitStatements(`SELECT 1; SELECT '${"x".repeat(100_000)}'; SELECT 3`);
    expect(statements.next().value?.sql).toBe("SELECT 1");
    expect(() => statements.next()).toThrow(/too long/);
  });

  it("limits the length of a statement, but not that of a script or of comments before it", () => {
    const longest = `SELECT '${"x".repeat(99_991)}'`;
    expect(split(`/* ${longest} */ ${longest}; ${longest}`)).toEqual([longest, longest]);
    expect(() => split(`${longest} `)).toThrow(/too long/);
    expect(() => split("(".repeat(1_000_000))).toThrow(/too long/);
  });

  it("measures the length of a statement in UTF-8 bytes", async () => {
    // Three bytes per character: 9 + 99,990 bytes fit, and three more do not.
    expect(split(`SELECT '${"한".repeat(33_330)}'`)).toHaveLength(1);
    await expectHranaError(() => split(`SELECT '${"한".repeat(33_331)}'`), "SQLITE_TOOBIG");
  });

  it.each(["\0", "SELECT 1\0; DELETE FROM t", "SELECT '\0'", "-- \0"])(
    "rejects the NUL character in %j",
    async (sql) => {
      await expectHranaError(() => split(sql), "SQL_PARSE_ERROR");
    },
  );
});

describe("parseSingleStatement", () => {
  it.each(["SELECT 1", " /* a */ SELECT 1; -- b\n;"])("accepts %j", (sql) => {
    expect(parseSingleStatement(sql).sql).toBe("SELECT 1");
  });

  it.each(["", " \n", ";", "-- 주석만", "/* a */;"])("finds no statement in %j", async (sql) => {
    await expectHranaError(() => parseSingleStatement(sql), "SQL_NO_STATEMENT");
  });

  it.each(["SELECT 1; SELECT 2", "SELECT 1;;x"])("finds many statements in %j", async (sql) => {
    await expectHranaError(() => parseSingleStatement(sql), "SQL_MANY_STATEMENTS");
  });
});

describe("parseTransactionCommand", () => {
  const parse = (sql: string) => parseTransactionCommand(parseSingleStatement(sql));

  it.each<[string, ReturnType<typeof parse>]>([
    ["BEGIN", "begin"],
    ["BEGIN DEFERRED", "begin"],
    ["begin /* c */ immediate transaction", "begin"],
    ["BEGIN EXCLUSIVE TRANSACTION", "begin"],
    ["BEGIN TRANSACTION READONLY", "begin"],
    ["COMMIT", "commit"],
    ["COMMIT TRANSACTION", "commit"],
    ["END", "commit"],
    ["END TRANSACTION;", "commit"],
    ["ROLLBACK", "rollback"],
    ["ROLLBACK TRANSACTION", "rollback"],
    ["ROLLBACK TRANSACTION name", "rollback"],
    ["ROLLBACK TO a", "rollback_to"],
    ["ROLLBACK TRANSACTION TO SAVEPOINT a", "rollback_to"],
    ["SAVEPOINT 저장점", "savepoint"],
    ['SAVEPOINT "a ""b"', "savepoint"],
    ["RELEASE a", "release"],
    ["RELEASE SAVEPOINT [a]", "release"],
    ["SELECT 1", null],
    ["EXPLAIN BEGIN", null],
    ['"BEGIN"', null],
  ])("parses %j as %j", (sql, expected) => {
    expect(parse(sql)).toBe(expected);
  });

  it.each([
    "BEGIN SELECT 1",
    "BEGIN IMMEDIATE DEFERRED",
    "COMMIT 5",
    "END x",
    "ROLLBACK TO",
    "ROLLBACK a",
    "SAVEPOINT",
    "RELEASE a b",
  ])("rejects the malformed statement %j", async (sql) => {
    await expectHranaError(() => parse(sql), "SQL_PARSE_ERROR");
  });
});

describe("classifyStatement", () => {
  const classify = (sql: string) => classifyStatement(parseSingleStatement(sql));

  it.each([
    "SELECT * FROM t",
    "/* DELETE */ select replace(name, 'a', 'b') FROM t -- DROP",
    "VALUES (1), (2)",
    "PRAGMA table_info(t)",
    "EXPLAIN DELETE FROM t",
    "WITH a AS (SELECT 1), b(x) AS NOT MATERIALIZED (SELECT 2) SELECT * FROM a, b",
    "WITH RECURSIVE 数 AS (SELECT 1) SELECT * FROM 数",
    "WITH a AS (SELECT 'INSERT') VALUES (1)",
  ])("recognizes the query %j", (sql) => {
    expect(classify(sql)).toEqual({ kind: "read", isInsert: false, hasReturning: false });
  });

  it.each<[string, boolean, boolean]>([
    ["INSERT INTO t VALUES (1)", true, false],
    ["replace INTO t VALUES (1) returning *", true, true],
    ["UPDATE t SET a = 1 RETURNING a", false, true],
    ["DELETE FROM t", false, false],
    ["WITH a AS (SELECT 1) DELETE FROM t RETURNING (SELECT 1)", false, true],
    ["WITH a AS (SELECT ')') INSERT INTO t SELECT * FROM a", true, false],
    ['WITH RECURSIVE "é" (n) AS (SELECT 1) UPDATE t SET a = 1', false, false],
    ["INSERT INTO t VALUES ('RETURNING') -- RETURNING *", true, false],
    ['UPDATE t SET "returning" = 1', false, false],
    ["INSERT INTO t SELECT * FROM (SELECT returning FROM u)", true, false],
    ["DELETE FROM t WHERE a IN (SELECT returning FROM u) RETURNING a", false, true],
  ])("recognizes the write %j", (sql, isInsert, hasReturning) => {
    expect(classify(sql)).toEqual({ kind: "write", isInsert, hasReturning });
  });

  it.each([
    "CREATE TABLE t (a)",
    "DROP TABLE t",
    "ANALYZE",
    "WITH a AS (SELECT 1",
    "WITH a SELECT 1",
    "СELECT 1",
    "\u00a0SELECT 1",
    "\uFEFFSELECT 1",
    "\vSELECT 1",
  ])("does not classify %j", (sql) => {
    expect(classify(sql).kind).toBe("other");
  });
});

const int = (value: number | bigint): SqlArg => ({ type: "integer", value: BigInt(value) });
const text = (value: string): SqlArg => ({ type: "text", value });

/** Turns `{ name: value }` into a list of named arguments. */
const named = (values: Record<string, SqlArg>): NamedArg[] =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

const bind = (sql: string, args: SqlArg[] = [], namedArgs: NamedArg[] = []) =>
  bindParameters(parseSingleStatement(sql), args, namedArgs);

/** Runs the bound statement in D1 and returns its first row. */
async function run(sql: string, args: SqlArg[] = [], namedArgs: NamedArg[] = []) {
  const bound = bind(sql, args, namedArgs);
  const [row] = await env.DB.prepare(bound.sql)
    .bind(...bound.params)
    .raw();
  return row;
}

describe("bindParameters", () => {
  it("shares one value between repeated parameters", () => {
    expect(bind("SELECT :a, ?, :a, ?1", [text("x")], named({ a: text("y") }))).toEqual({
      sql: "SELECT ?1, ?2, ?1, ?2",
      params: ["y", "x"],
    });
  });

  it("numbers positional parameters like SQLite", () => {
    const args = ["a", "b", "c", "d"].map(text);
    expect(bind("SELECT ?, ?3, ?, ?2", args).params).toEqual(["a", "c", "d", "b"]);
    expect(bind("SELECT ?2", [text("a"), text("b")]).params).toEqual(["b"]);
  });

  it("resolves names with and without a prefix", () => {
    const args = named({ a: text("bare"), "@b": text("at"), $c: text("dollar") });
    expect(bind("SELECT :a, @b, $c", [], args).params).toEqual(["bare", "at", "dollar"]);
  });

  it("prefers an exact name over a name without a prefix", () => {
    const args = named({ a: text("bare"), ":a": text("exact") });
    expect(bind("SELECT :a, @a", [], args).params).toEqual(["exact", "bare"]);
  });

  it("ignores parameters inside literals, identifiers and comments", () => {
    const sql = "SELECT '?', \":a\", [?1], `@b`, x'3f' /* ? */, ? -- :b";
    expect(bind(sql, [text("x")]).params).toEqual(["x"]);
  });

  it.each<[string, SqlArg[], Record<string, SqlArg>]>([
    ["SELECT ?", [], {}],
    ["SELECT ?, ?", [text("a")], {}],
    ["SELECT ?2", [text("a")], {}],
    ["SELECT ?", [text("a"), text("b")], {}],
    ["SELECT 1", [text("a")], {}],
    ["SELECT :a", [], {}],
    ["SELECT :a", [text("a")], {}],
    ["SELECT ?", [], { "?": text("a") }],
    ["SELECT :a", [], { a: text("a"), b: text("b") }],
    ["SELECT :a", [], { a: text("a"), ":a": text("b") }],
    ["SELECT ?0", [text("a")], {}],
    ["SELECT ?101", Array.from({ length: 101 }, () => text("a")), {}],
  ])("rejects mismatched arguments for %j", async (sql, args, namedArgs) => {
    await expectHranaError(() => bind(sql, args, named(namedArgs)), "ARGS_INVALID");
  });

  it("rejects a named argument that is specified twice", async () => {
    const twice = [...named({ a: text("x") }), ...named({ a: text("y") })];
    await expectHranaError(() => bind("SELECT :a", [], twice), "ARGS_INVALID");
  });

  it("permits 100 distinct parameters, however often they occur", async () => {
    const names = Array.from({ length: 60 }, (_, i) => `:n${i}`);
    const args = Array.from({ length: 40 }, (_, i) => int(i));
    const namedArgs = names.map((name) => ({ name, value: text(name) }));
    const sql = (count: number) =>
      `WITH v (x) AS (VALUES ${[...names, ...names, ...Array(count).fill("?")]
        .map((parameter) => `(${parameter})`)
        .join()}) SELECT count(*) FROM v`;
    expect(await run(sql(40), args, namedArgs)).toEqual([160]);
    await expectHranaError(() => bind(sql(41), [...args, int(0)], namedArgs), "ARGS_INVALID");
  });

  it.each([2n ** 53n, -(2n ** 53n), 2n ** 63n])("rejects the unsafe integer %s", async (value) => {
    await expectHranaError(() => bind("SELECT ?", [int(value)]), "INTEGER_OVERFLOW");
  });

  it("casts integers, because D1 binds numbers as REAL", async () => {
    expect(bind("SELECT ?", [int(5)]).sql).toContain("CAST(?1 AS INTEGER)");
    expect(await run("SELECT typeof(?), ? / ?", [int(5), int(5), int(2)])).toEqual(["integer", 2]);
    const float: SqlArg = { type: "float", value: 5 };
    expect(await run("SELECT typeof(?1), ?1 / ?2", [float, int(2)])).toEqual(["real", 2.5]);
  });

  it.each([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0])(
    "binds the integer %d exactly",
    async (value) => {
      expect(await run("SELECT CAST(? AS TEXT)", [int(value)])).toEqual([String(value)]);
    },
  );

  it("compares an integer argument with a text column like SQLite does", async () => {
    await env.DB.exec("CREATE TABLE t (name TEXT); INSERT INTO t VALUES ('5'), ('05')");
    // A bare CAST would have INTEGER affinity and match '05' as well.
    expect(await run("SELECT count(*) FROM t WHERE name = ?", [int(5)])).toEqual([1]);
  });

  it("separates an integer from a keyword in front of it", async () => {
    expect(await run("SELECT?1 WHERE:a=1", [int(5)], named({ a: int(1) }))).toEqual([5]);
  });

  it("does not turn a syntax error into a valid statement", async () => {
    await expect(run("SELECT 1 ?", [int(5)])).rejects.toThrow(/syntax error/);
    await expect(run("SELECT max ?", [int(5)])).rejects.toThrow(/syntax error/);
  });

  it("round-trips multilingual text, blobs and nulls", async () => {
    const blob: SqlArg = { type: "blob", value: new Uint8Array([0, 255, 1]) };
    const row = await run(
      `SELECT :이름, @имя, $名前, ${UNICODE_SAMPLES.map(() => "?").join()}, hex(?), ?`,
      [...UNICODE_SAMPLES.map(text), blob, { type: "null" }],
      named({ 이름: text("'; DROP TABLE t; --"), имя: text("مرحبا"), 名前: text("👩‍👩‍👧") }),
    );
    expect(row).toEqual([
      "'; DROP TABLE t; --",
      "مرحبا",
      "👩‍👩‍👧",
      ...UNICODE_SAMPLES,
      "00FF01",
      null,
    ]);
  });
});
