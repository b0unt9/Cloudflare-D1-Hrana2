import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

/** Quotes a name for use as an SQL identifier. */
const quote = (name: string) => `"${name.replaceAll('"', () => '""')}"`;

// Tests in one file share a D1 database, so drop everything that earlier tests created.
beforeEach(async () => {
  const { results } = await env.DB.prepare(
    `SELECT type, name FROM sqlite_master
     WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
       AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`,
  ).all<{ type: string; name: string }>();
  if (results.length === 0) return;
  await env.DB.batch([
    // Tables may refer to each other, and this check happens only after all of them are gone.
    env.DB.prepare("PRAGMA defer_foreign_keys = ON"),
    ...results.map(({ type, name }) => env.DB.prepare(`DROP ${type} ${quote(name)}`)),
  ]);
});
