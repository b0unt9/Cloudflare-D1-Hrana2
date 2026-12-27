# Protocol compatibility

This server implements [Hrana 2](https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_2_SPEC.md) over HTTP on top of Cloudflare D1. It differs from other libSQL servers in the ways described below.

## Endpoints

| Request | Purpose |
|---|---|
| `GET /v2` | Protocol version check, which needs no token |
| `POST /v2/pipeline` | Execute requests |
| `OPTIONS` on any path | CORS preflight |

Pipeline requests carry the token in the `Authorization: Bearer` header. Any origin may use the server.

Clients that prefer Hrana 3 request `/v3-protobuf` first. That path does not exist, so they fall back to Hrana 2.

## Features

| Feature | Supported |
|---|:-:|
| `execute`, `batch`, `sequence` | Yes |
| `store_sql`, `close_sql` | Yes |
| Conditional batch steps | Yes |
| `is_autocommit` condition, which Hrana 2 does not define | Yes |
| Transactions within one `batch` or `sequence` | Yes |
| Transactions across requests | No |
| Savepoints | No |
| `describe` | No |
| WebSocket | No |
| Hrana 3, Protobuf and cursors | No |

A column's declared type (`decltype`) is always `null`, because D1 does not expose it.

### Stateless streams

The server keeps no state between HTTP requests. Every response contains `"baton": null`, and a request with a baton fails with `BATON_INVALID`. `store_sql` keeps an SQL text until the end of the same pipeline. As the protocol requires, `close_sql` ignores unknown IDs.

`close` is optional. Requests after it fail with `STREAM_CLOSED`.

## Transactions

D1 does not execute `BEGIN`, `COMMIT` or `ROLLBACK`. Its only transaction primitive is `DB.batch()`, which takes all statements at once and rolls back all of them if one fails. The server maps transactions within a single `batch` or `sequence` onto it:

- After `BEGIN`, it checks and binds each statement but does not run it yet.
- At `COMMIT` or `END`, it sends all of them to D1 in one `DB.batch()` call and fills in their results.
- At `ROLLBACK`, it discards them without calling D1.

Statements outside of a transaction run one by one and stay in effect if a later one fails.

### What does not work

- **Interactive transactions.** `client.transaction()` sends `BEGIN` and `COMMIT` in different HTTP requests, but D1 cannot keep a transaction open in between. If a transaction is still open at the end of a `batch` or `sequence`, the request fails with `INTERACTIVE_TX_NOT_SUPPORTED`, and none of the statements after `BEGIN` run. A single `execute` rejects all transaction control with the same error.
- **Savepoints and nested transactions.** `DB.batch()` cannot undo a part of its statements, so `SAVEPOINT`, `RELEASE`, `ROLLBACK TO` and a second `BEGIN` fail with `TX_STATEMENT_NOT_SUPPORTED`.
- **Recovery inside a transaction.** SQLite can continue a transaction after a failed statement. Here, the first error aborts the transaction. Later steps whose condition is met fail with `TX_STATEMENT_NOT_SUPPORTED`, `COMMIT` is skipped, and `ROLLBACK` succeeds.
- **Decisions based on results.** Until `COMMIT`, conditions are evaluated as if every buffered statement had succeeded.

### Results of failed transactions

- **Errors that D1 reports at `COMMIT`**, such as a violated constraint, belong to an unknown statement, because D1 does not say which one failed. The server reports the error for the first statement of the transaction. All other steps, including `COMMIT`, have neither a result nor an error. In `@libsql/client`, `statementIndex` is therefore always 0 for these errors.
- **Errors that the server detects before `COMMIT`**, such as a missing argument, are reported for the exact statement. Statements before it did not run either, but they have an empty result, so that clients find the statement that caused the error.
- **Statements before an explicit `ROLLBACK`** have neither a result nor an error, because they never ran.

### Columns with the same name

D1 returns the results of `DB.batch()` as objects whose keys are the column names. Inside a transaction, and for writes with `RETURNING`, this has three consequences:

- Columns with the same name are merged into one that contains the last value. Give them distinct names with `AS`.
- Columns whose names are whole numbers, such as those of `SELECT 2, 1`, come first in ascending order.
- The columns of a result without rows are unknown, so `cols` is empty.

A query outside of a transaction uses `raw({ columnNames: true })` instead, which preserves the names and order of all columns.

### Foreign keys

D1 always enforces foreign keys, so `PRAGMA foreign_keys = OFF` has no effect. `client.migrate()` relies on this pragma and works only if no migration violates a foreign key on the way. Otherwise, start the transaction with `PRAGMA defer_foreign_keys = ON`, which delays the check until `COMMIT`.

## Statements and arguments

- An `execute` request or batch step must contain exactly one statement. Use `sequence`, or `client.executeMultiple()`, for scripts.
- Named arguments fill parameters such as `:name`, `@name` and `$name`. The prefix may be omitted.
- Positional arguments fill only `?` and `?NNN` parameters. They cannot be used for named parameters.
- Every parameter needs an argument, and every argument must be used. Otherwise the statement fails with `ARGS_INVALID`. As in SQLite, `?2` on its own expects two positional arguments.
- Parameters are rewritten before a statement reaches D1. This is only visible in the names of columns without an alias: `SELECT ?` returns a column that is named after the rewritten parameter.

## Values

- **Integer arguments** outside the range -(2^53 - 1) to 2^53 - 1 are rejected with `INTEGER_OVERFLOW`. Within it, they are bound with `CAST(? AS INTEGER)`, because D1 would otherwise bind them as `REAL`.
- **Integers in results** beyond this range are returned as rounded floating-point numbers. To read them exactly, select them with `CAST(... AS TEXT)`.
- **Whole floating-point numbers** such as `5.0` are returned as integers, because D1 does not distinguish them in results.
- **Infinite numbers** become `NULL` in D1 itself. If D1 ever returns a number that JSON cannot represent, the statement fails with `FLOAT_NOT_FINITE`. Infinite arguments are rejected with `PROTOCOL_ERROR`.
- **Blobs** must be valid Base64, with or without padding. Other data is rejected with `PROTOCOL_ERROR`.
- **Text** may contain any Unicode characters. SQL text must not contain NUL characters.

### Counts and row IDs

`affected_row_count` is the number that D1 reports, which includes rows changed by triggers. It is 0 for statements other than `INSERT`, `REPLACE`, `UPDATE` and `DELETE`.

`last_insert_rowid` is only set after an `INSERT` or `REPLACE` that changed a row. It is `null` if the row ID exceeds 2^53 - 1, because D1 only returns it rounded. For a table without row IDs, it is meaningless.

## Limits

| Limit | Value |
|---|---|
| Request body size | 15 MiB |
| Size of all results in a pipeline | About 16 MiB |
| Statement length | 100 KB |
| Distinct parameters per statement | 100 |
| Stored SQL text | 2 MB each, 16 MiB per pipeline |
| Nesting depth of batch conditions | 100 |

Requests also have a [rate limit](security-and-waf.md#rate-limit), which you can configure. The [limits of D1](https://developers.cloudflare.com/d1/platform/limits/) apply in addition, such as 100 columns per result.

If the results of a pipeline exceed the limit, the whole request fails with `RESPONSE_TOO_LARGE`. Statements that have already run stay in effect. Column names and error messages count towards the size.

## Error codes

Errors have the form `{ "message": "...", "code": "..." }`. If a single statement or stream request fails, its error is part of a response with status `200`. If a whole HTTP request fails, the response has the status below.

| Code | HTTP status | Meaning |
|---|---|---|
| `AUTH_INVALID` | 401 | The `Authorization` header is missing or malformed, or the token is wrong. |
| `AUTH_MISCONFIGURED` | 500 | `AUTH_TOKEN` is not set or shorter than 32 bytes. |
| `RATE_LIMITED` | 429 | The client has exceeded the [rate limit](security-and-waf.md#rate-limit). |
| `NOT_FOUND` | 404 | The path does not exist. |
| `METHOD_NOT_ALLOWED` | 405 | The path does not support the HTTP method. |
| `REQUEST_TOO_LARGE` | 413 | The request body is too large. |
| `RESPONSE_TOO_LARGE` | 500 | The results of the pipeline are too large. |
| `PROTOCOL_ERROR` | 400 | The request violates the Hrana protocol. If a stored SQL ID is already in use, only the `store_sql` request fails. |
| `BATON_INVALID` | 400 | The request contains a baton, although the server never issues one. |
| `STREAM_CLOSED` | - | The request follows the `close` request of its pipeline. |
| `DESCRIBE_NOT_SUPPORTED` | - | The server does not implement `describe`. |
| `STORED_SQL_NOT_FOUND` | - | No SQL text is stored under the `sql_id`. |
| `STORED_SQL_TOO_LARGE` | - | The SQL text, or all stored SQL texts together, exceed the [limits](#limits). |
| `SQL_NO_STATEMENT` | - | The SQL text contains no statement. |
| `SQL_MANY_STATEMENTS` | - | The SQL text contains more than one statement. |
| `SQL_PARSE_ERROR` | - | The SQL text contains a NUL character or malformed transaction control. |
| `ARGS_INVALID` | - | The arguments do not match the statement parameters, or there are too many. |
| `INTEGER_OVERFLOW` | - | An integer argument exceeds 53 bits. |
| `FLOAT_NOT_FINITE` | - | The result contains a number that JSON cannot represent. |
| `INTERACTIVE_TX_NOT_SUPPORTED` | - | A transaction was still open at the end of the request. |
| `TX_STATEMENT_NOT_SUPPORTED` | - | The statement [cannot be part of a transaction](#what-does-not-work) on D1. |
| `INTERNAL_ERROR` | 500 | The server or D1 failed unexpectedly. The Worker logs contain the details. |

SQLite errors use the most specific [result code](https://www.sqlite.org/rescode.html) that D1 reports, such as `SQLITE_ERROR`, `SQLITE_CONSTRAINT` or `SQLITE_CONSTRAINT_UNIQUE`. A statement that exceeds the length limit fails with `SQLITE_TOOBIG`.
