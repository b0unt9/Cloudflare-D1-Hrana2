import { env, exports } from "cloudflare:workers";
import { type Client, createClient, type InValue } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ORIGIN } from "../support/requests";
import { UNICODE_SAMPLES } from "../support/samples";

let client: Client;

const connect = (options: { authToken?: string; intMode?: "bigint" } = {}) =>
  createClient({
    url: ORIGIN,
    authToken: env.AUTH_TOKEN,
    fetch: (req: Request) => exports.default.fetch(req),
    ...options,
  });

beforeEach(async () => {
  client = connect();
  await client.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, data BLOB)");
});

afterEach(() => client.close());

const count = async () => (await client.execute("SELECT count(*) AS n FROM t")).rows[0]?.n;

describe("@libsql/client over HTTP", () => {
  it("creates, reads, updates and deletes rows", async () => {
    expect(client.protocol).toBe("http");
    const inserted = await client.execute({
      sql: "INSERT INTO t (name) VALUES (?), (?)",
      args: ["하나", "два"],
    });
    expect([inserted.rowsAffected, inserted.lastInsertRowid]).toEqual([2, 2n]);

    const { columns, rows } = await client.execute("SELECT id, name AS 이름 FROM t ORDER BY id");
    expect(columns).toEqual(["id", "이름"]);
    expect(rows.map((row) => [row.id, row.이름])).toEqual([
      [1, "하나"],
      [2, "два"],
    ]);

    const updated = await client.execute("UPDATE t SET name = 'שלום' WHERE id = 1");
    expect([updated.rowsAffected, updated.lastInsertRowid]).toEqual([1, undefined]);
    expect((await client.execute("DELETE FROM t WHERE id > 0")).rowsAffected).toBe(2);
    expect((await client.execute("SELECT * FROM t")).rows).toEqual([]);
  });

  it("returns the rows of RETURNING together with the counts", async () => {
    const result = await client.execute({
      sql: "INSERT INTO t (name, data) VALUES (?, ?) RETURNING *",
      args: ["مرحبا", null],
    });
    expect(result.columns).toEqual(["id", "name", "data"]);
    expect({ ...result.rows[0] }).toEqual({ id: 1, name: "مرحبا", data: null });
    expect([result.rowsAffected, result.lastInsertRowid]).toEqual([1, 1n]);
  });

  it("preserves columns with the same name", async () => {
    const { columns, rows } = await client.execute("SELECT 1 AS x, 2 AS x");
    expect(columns).toEqual(["x", "x"]);
    expect([rows[0]?.[0], rows[0]?.[1]]).toEqual([1, 2]);
  });

  it("round-trips every type of value", async () => {
    const values: InValue[] = [null, 1.5, "", ...UNICODE_SAMPLES, "x".repeat(200_000)];
    const { rows } = await client.execute({
      sql: `SELECT ${values.map(() => "?").join()}`,
      args: values,
    });
    expect(Array.from({ length: values.length }, (_, i) => rows[0]?.[i])).toEqual(values);
  });

  it("round-trips blobs", async () => {
    const data = Uint8Array.from({ length: 256 }, (_, i) => i);
    await client.execute({ sql: "INSERT INTO t (data) VALUES (?)", args: [data] });
    const single = await client.execute("SELECT data, typeof(data) AS type FROM t");
    expect(single.rows[0]?.type).toBe("blob");
    expect(new Uint8Array(single.rows[0]?.data as ArrayBuffer)).toEqual(data);
    const [batched] = await client.batch(["SELECT data FROM t"], "read");
    expect(new Uint8Array(batched?.rows[0]?.data as ArrayBuffer)).toEqual(data);
  });

  it("binds bigint arguments as integers and numbers as floats", async () => {
    const integers = await client.execute({ sql: "SELECT typeof(?), ? / ?", args: [5n, 5n, 2n] });
    expect([integers.rows[0]?.[0], integers.rows[0]?.[1]]).toEqual(["integer", 2]);
    const floats = await client.execute({ sql: "SELECT typeof(?), ? / ?", args: [5, 5, 2] });
    expect([floats.rows[0]?.[0], floats.rows[0]?.[1]]).toEqual(["real", 2.5]);
  });

  it("round-trips the largest and smallest safe integers", async () => {
    const precise = connect({ intMode: "bigint" });
    const args = [BigInt(Number.MAX_SAFE_INTEGER), BigInt(Number.MIN_SAFE_INTEGER)];
    const { rows } = await precise.execute({ sql: "SELECT ?, ?", args });
    expect([rows[0]?.[0], rows[0]?.[1]]).toEqual(args);
    precise.close();
    await expect(client.execute({ sql: "SELECT ?", args: [2n ** 53n] })).rejects.toMatchObject({
      code: "INTEGER_OVERFLOW",
    });
  });

  it("binds named arguments", async () => {
    const { rows } = await client.execute({
      sql: "SELECT :이름 || @b || $c || :이름 AS joined",
      args: { 이름: "가", b: "б", c: "ج" },
    });
    expect(rows[0]?.joined).toBe("가бج가");
    const missing = client.execute({ sql: "SELECT :a", args: { b: 1 } });
    await expect(missing).rejects.toMatchObject({ code: "ARGS_INVALID" });
  });

  it.each(["write", "read", "deferred"] as const)("commits a %s batch", async (mode) => {
    const results = await client.batch(
      [
        { sql: "INSERT INTO t (id, name) VALUES (?, ?)", args: [1n, "a"] },
        { sql: "INSERT INTO t (id, name) VALUES (?, ?)", args: [2n, "b"] },
        "SELECT name FROM t ORDER BY id",
      ],
      mode,
    );
    expect(results.map((result) => result.rowsAffected)).toEqual([1, 1, 0]);
    expect(results[1]?.lastInsertRowid).toBe(2n);
    expect(results[2]?.rows.map((row) => row.name)).toEqual(["a", "b"]);
  });

  it("rolls a batch back when a constraint fails", async () => {
    await client.executeMultiple(`
      CREATE TABLE child (t_id INTEGER REFERENCES t (id));
      CREATE TABLE positive (n INTEGER CHECK (n > 0));
    `);
    for (const [sql, code] of [
      ["INSERT INTO t (name) VALUES ('a')", "SQLITE_CONSTRAINT_UNIQUE"],
      ["INSERT INTO child VALUES (404)", "SQLITE_CONSTRAINT_FOREIGNKEY"],
      ["INSERT INTO positive VALUES (-1)", "SQLITE_CONSTRAINT_CHECK"],
    ] as const) {
      const failed = client.batch(["INSERT INTO t (name) VALUES ('a')", sql, "SELECT 1"], "write");
      await expect(failed).rejects.toMatchObject({
        name: "LibsqlBatchError",
        code: expect.stringMatching(new RegExp(`^(SQLITE_CONSTRAINT|${code})$`)),
        message: expect.stringContaining("constraint failed"),
      });
      expect(await count()).toBe(0);
    }
  });

  it("reports the index of a statement with wrong arguments", async () => {
    const failed = client.batch(
      ["INSERT INTO t (id) VALUES (1)", { sql: "INSERT INTO t (id) VALUES (?)", args: [] }],
      "write",
    );
    await expect(failed).rejects.toMatchObject({ code: "ARGS_INVALID", statementIndex: 1 });
    expect(await count()).toBe(0);
  });

  it("runs scripts with and without a transaction", async () => {
    await client.executeMultiple(`
      CREATE TABLE log (id); -- 주석; комментарий
      CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END;
      INSERT INTO t (name) VALUES ('a;b');
    `);
    await client.executeMultiple(`
      BEGIN;
      INSERT INTO t (name) VALUES ('c');
      INSERT INTO t (name) VALUES ('d');
      COMMIT;
    `);
    expect((await client.execute("SELECT count(*) AS n FROM log")).rows[0]?.n).toBe(3);

    const failed = client.executeMultiple(`
      BEGIN;
      INSERT INTO t (name) VALUES ('e');
      INSERT INTO t (name) VALUES ('a;b');
      COMMIT;
    `);
    await expect(failed).rejects.toMatchObject({
      code: expect.stringMatching(/^SQLITE_CONSTRAINT/),
    });
    expect(await count()).toBe(3);
  });

  it("runs schema migrations", async () => {
    await client.migrate([
      "CREATE TABLE 사용자 (id INTEGER PRIMARY KEY, 메모 TEXT DEFAULT '없음')",
      "INSERT INTO 사용자 (id) VALUES (1)",
      "ALTER TABLE 사용자 ADD COLUMN email TEXT",
    ]);
    expect({ ...(await client.execute("SELECT * FROM 사용자")).rows[0] }).toEqual({
      id: 1,
      메모: "없음",
      email: null,
    });
  });

  it("rejects interactive transactions without side effects", async () => {
    const transaction = await client.transaction("write");
    await expect(transaction.execute("INSERT INTO t (id) VALUES (1)")).rejects.toMatchObject({
      code: "INTERACTIVE_TX_NOT_SUPPORTED",
    });
    transaction.close();
    expect(await count()).toBe(0);
  });

  it("rejects a wrong token", async () => {
    const stranger = connect({ authToken: "x".repeat(40) });
    await expect(stranger.execute("SELECT 1")).rejects.toMatchObject({
      message: expect.stringContaining("The auth token is wrong"),
    });
    stranger.close();
  });
});
