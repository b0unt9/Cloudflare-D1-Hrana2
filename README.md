# Cloudflare-D1-Hrana2

A [libSQL](https://github.com/tursodatabase/libsql) server for a single Cloudflare D1 database. One stateless Worker speaks the Hrana 2 protocol over HTTP, so `@libsql/client` and Drizzle ORM can use D1 from anywhere, not only from other Workers.

## Features

- **Hrana 2 over HTTP** with `execute`, `batch`, `sequence` and stored SQL
- **Atomic batches**: `client.batch()` and scripts with `BEGIN ... COMMIT` run as a single `DB.batch()` call
- **Exact values**: integers keep their storage class, and blobs and Unicode text survive the round trip
- **One secret**: clients authenticate with a static token that is compared in constant time
- **Rate limit** per client address, enforced before authentication and D1
- **No runtime dependencies**

Interactive transactions (`client.transaction()`) are not supported, because D1 cannot keep a transaction open between requests. Use `client.batch()` instead. See [Protocol compatibility](docs/protocol-compatibility.md) for all differences from other servers.

## Architecture

```mermaid
flowchart LR
  client["libSQL client"]

  subgraph zone["db.example.com"]
    waf["WAF rules"]
    subgraph worker["Stateless Worker"]
      limit["Rate limit<br/>per address"]
      auth["AUTH_TOKEN<br/>verification"]
      engine["Hrana 2 engine"]
    end
  end

  d1[("D1 database")]

  client -- "POST /v2/pipeline" --> waf --> limit --> auth --> engine
  engine -- "raw(), run(), all(), batch()" --> d1
```

Each deployment exposes exactly one database. To expose another one, deploy the Worker again with a different name, token and D1 binding.

## Quickstart

You need [Node.js](https://nodejs.org/) 22.19 or later and [pnpm](https://pnpm.io/) 10.

### Run it locally

```sh
pnpm install
cp .dev.vars.example .dev.vars
```

Set `AUTH_TOKEN` in `.dev.vars` to a random value of at least 32 bytes, such as the output of `openssl rand -base64 48`. Then start the server:

```sh
pnpm dev
```

It listens on `http://localhost:8787` and stores its data in a local D1 database under `.wrangler/`.

### Deploy it

1. Create a D1 database:

   ```sh
   pnpm wrangler d1 create hrana
   ```

2. Add the `database_id` that the command prints to `d1_databases` in `wrangler.jsonc`.

3. Add your hostname to `wrangler.jsonc`. The Worker has no `workers.dev` address, so it cannot be reached without routes. The two routes cover everything that the server answers, and no other path invokes the Worker:

   ```jsonc
   "routes": [
     { "pattern": "db.example.com/v2", "zone_name": "example.com" },
     { "pattern": "db.example.com/v2/pipeline", "zone_name": "example.com" }
   ],
   ```

   Routes need a proxied DNS record for the hostname. The [security guide](docs/security-and-waf.md#explicit-routes) explains how to create it, and [wrangler.example.jsonc](wrangler.example.jsonc) contains a complete configuration.

4. Deploy. Note the `run`: `pnpm deploy` is a different, built-in command.

   ```sh
   pnpm run deploy
   ```

5. Set the token. Until then, the server rejects every pipeline request.

   ```sh
   pnpm wrangler secret put AUTH_TOKEN
   ```

6. Add the [firewall rules](docs/security-and-waf.md#waf-custom-rules).

## Connect

### `@libsql/client`

```ts
import { createClient } from "@libsql/client";

const client = createClient({
  url: "https://db.example.com",
  authToken: process.env.AUTH_TOKEN,
});

await client.batch(
  [
    "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT)",
    { sql: "INSERT INTO users (name) VALUES (?)", args: ["Ada"] },
  ],
  "write",
);
const { rows } = await client.execute("SELECT * FROM users");
```

Use an `https:` URL, or `http://localhost:8787` during development.

### Drizzle ORM

```ts
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const users = sqliteTable("users", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
});

const client = createClient({
  url: "https://db.example.com",
  authToken: process.env.AUTH_TOKEN,
});
const db = drizzle(client);

await db.batch([
  db.insert(users).values({ name: "Who" }),
  db.insert(users).values({ name: "Are" }),
  db.insert(users).values({ name: "You" }),
]);
const everyone = await db.select().from(users);
```

`db.batch()` is atomic. `db.transaction()` is an interactive transaction and fails with `INTERACTIVE_TX_NOT_SUPPORTED`.

### Use `bigint` for integers

`@libsql/client` sends every JavaScript `number` as a floating-point value, even a whole number. This matters wherever SQLite distinguishes the two, such as in divisions. Pass a `bigint` to bind an integer:

```ts
await client.execute({ sql: "SELECT ? / ?", args: [5, 2] }); // 2.5
await client.execute({ sql: "SELECT ? / ?", args: [5n, 2n] }); // 2
```

## Development

| Command | Purpose |
|---|---|
| `pnpm dev` | Run the server locally |
| `pnpm typecheck` | Type-check the Worker and the tests |
| `pnpm lint` | Check formatting and lint rules with Biome |
| `pnpm format` | Fix formatting and lint errors |
| `pnpm test` | Run all unit, end-to-end and documentation tests |
| `pnpm deploy:dry-run` | Bundle the Worker without deploying it |

Tests run in `workerd`, the Cloudflare Workers runtime, with a real local D1 database. The end-to-end tests connect the official clients to the Worker.

## Documentation

- [Protocol compatibility](docs/protocol-compatibility.md): supported features, transactions, values, limits and error codes
- [Security and WAF](docs/security-and-waf.md): token, routes, firewall rules, rate limit and token rotation

## License

[MIT](LICENSE)
