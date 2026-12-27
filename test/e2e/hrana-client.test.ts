import { env, exports } from "cloudflare:workers";
import * as hrana from "@libsql/hrana-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ORIGIN } from "../support/requests";

let client: hrana.HttpClient;
let stream: hrana.HttpStream;
/** Requests that the client has sent. */
let requests: Request[];

function connect(protocolVersion?: 2 | 3): hrana.HttpClient {
  const send = (req: Request) => {
    requests.push(req);
    return exports.default.fetch(req);
  };
  return hrana.openHttp(ORIGIN, env.AUTH_TOKEN, send, undefined, protocolVersion);
}

beforeEach(async () => {
  requests = [];
  client = connect();
  stream = client.openStream();
  await stream.run("CREATE TABLE t (a UNIQUE)");
});

afterEach(() => client.close());

describe("@libsql/hrana-client over HTTP", () => {
  it("negotiates version 2 without a token", async () => {
    expect((await exports.default.fetch(`${ORIGIN}/v2`)).status).toBe(200);

    // A client that prefers Hrana 3 checks for it first and falls back to Hrana 2.
    const newer = connect(3);
    expect(await newer.getVersion()).toBe(2);
    const probe = requests.at(-1);
    expect([probe?.method, probe?.url]).toEqual(["GET", `${ORIGIN}/v3-protobuf`]);
    expect(probe?.headers.has("Authorization")).toBe(false);
    const negotiated = newer.openStream();
    expect((await negotiated.queryValue("SELECT 1")).value).toBe(1);
    expect(requests.at(-1)?.url).toBe(`${ORIGIN}/v2/pipeline`);
    newer.close();
  });

  it("stores, executes and closes SQL texts in one pipeline", async () => {
    const sql = stream.storeSql("SELECT ? || '!'");
    const values = [stream.queryValue([sql, ["안녕"]]), stream.queryValue([sql, ["שלום"]])];
    sql.close();
    expect((await Promise.all(values)).map(({ value }) => value)).toEqual(["안녕!", "שלום!"]);
  });

  it("reports the outcome of every conditional step", async () => {
    const batch = stream.batch();
    const first = batch.step();
    const second = batch.step();
    const steps = [
      first.run("INSERT INTO t VALUES ('é'), ('ß')"),
      second.condition(hrana.BatchCond.ok(first)).run("INSERT INTO t VALUES ('é')"),
      batch.step().condition(hrana.BatchCond.ok(second)).run("DELETE FROM t"),
      batch
        .step()
        .condition(hrana.BatchCond.and(batch, [hrana.BatchCond.error(second)]))
        .queryValue("SELECT count(*) FROM t"),
    ];
    const settled = Promise.allSettled(steps);
    await batch.execute();
    const [inserted, failed, skipped, counted] = await settled;
    expect(inserted).toMatchObject({ value: { affectedRowCount: 2 } });
    expect(failed).toMatchObject({
      reason: { code: expect.stringMatching(/^SQLITE_CONSTRAINT/) },
    });
    expect(skipped).toEqual({ status: "fulfilled", value: undefined });
    expect(counted).toMatchObject({ value: { value: 2 } });
  });

  it("commits a transaction in a batch", async () => {
    const batch = stream.batch();
    const begin = batch.step();
    const insert = batch.step();
    const steps = [
      begin.run("BEGIN"),
      insert.condition(hrana.BatchCond.ok(begin)).run("INSERT INTO t VALUES (1)"),
      batch.step().condition(hrana.BatchCond.ok(insert)).run("COMMIT"),
    ];
    await batch.execute();
    const [, inserted, committed] = await Promise.all(steps);
    expect(inserted?.affectedRowCount).toBe(1);
    expect(committed).toBeDefined();
    expect((await stream.queryValue("SELECT count(*) FROM t")).value).toBe(1);
  });

  it("fails a batch whose transaction remains open", async () => {
    const batch = stream.batch();
    batch
      .step()
      .run("BEGIN")
      .catch(() => {});
    await expect(batch.execute()).rejects.toMatchObject({ code: "INTERACTIVE_TX_NOT_SUPPORTED" });
  });

  it("runs sequences and rejects describe", async () => {
    await stream.sequence("INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)");
    expect((await stream.queryValue("SELECT count(*) FROM t")).value).toBe(2);
    await expect(stream.describe("SELECT 1")).rejects.toMatchObject({
      code: "DESCRIBE_NOT_SUPPORTED",
    });
  });

  it("closes the stream", async () => {
    const value = stream.queryValue("SELECT 1");
    stream.closeGracefully();
    expect((await value).value).toBe(1);
    expect(stream.closed).toBe(true);
    await expect(stream.queryValue("SELECT 1")).rejects.toThrow(hrana.ClosedError);
  });
});
