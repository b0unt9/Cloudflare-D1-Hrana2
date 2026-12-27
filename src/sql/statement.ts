import { Buffer } from "node:buffer";
import { HranaError } from "../errors";
import { type Token, tokenize } from "./lexer";

/** Maximum statement length that D1 accepts. */
export const MAX_STATEMENT_BYTES = 100_000;

/** A single SQL statement. */
export interface SqlStatement {
  /**
   * Statement text from its first token up to, but not including, its terminating semicolon.
   *
   * Trailing whitespace and comments are kept because SQLite stores them with the definition of an
   * index.
   */
  readonly sql: string;
  /** Tokens other than whitespace and comments, with offsets relative to {@link sql}. */
  readonly tokens: readonly Token[];
}

function isCreateTrigger(tokens: readonly Token[]): boolean {
  let i = 0;
  if (tokens[i]?.keyword === "EXPLAIN") {
    i = tokens[1]?.keyword === "QUERY" && tokens[2]?.keyword === "PLAN" ? 3 : 1;
  }
  if (tokens[i++]?.keyword !== "CREATE") return false;
  if (tokens[i]?.keyword === "TEMP" || tokens[i]?.keyword === "TEMPORARY") i++;
  return tokens[i]?.keyword === "TRIGGER";
}

/**
 * Reports whether a semicolon that follows the given tokens terminates the statement.
 *
 * The body of a trigger contains semicolons of its own and ends with `; END`.
 */
function isTerminated(tokens: readonly Token[]): boolean {
  if (!isCreateTrigger(tokens)) return true;
  return tokens.at(-1)?.keyword === "END" && tokens.at(-2)?.text === ";";
}

/**
 * Splits SQL text into individual statements.
 *
 * D1 runs all statements of a text that is passed to one `prepare()` call but returns only the last
 * result, so every statement has to be prepared on its own.
 *
 * Text that is not valid SQL is returned as is, so that SQLite reports the error.
 *
 * Statements are read on demand, because the tokens of a long script take up much more memory than
 * its text. Callers should not keep the statements of a script longer than necessary.
 *
 * @param sql - SQL text with any number of statements.
 * @returns A generator of the statements in order. Empty statements are omitted.
 * @throws {@link HranaError} `SQL_PARSE_ERROR` if the text contains a NUL character, at which
 * SQLite would silently stop reading, or `SQLITE_TOOBIG` when it reaches a statement that exceeds
 * {@link MAX_STATEMENT_BYTES}.
 */
export function* splitStatements(sql: string): Generator<SqlStatement, void> {
  if (sql.includes("\0")) {
    throw new HranaError("SQL_PARSE_ERROR", "SQL text must not contain NUL characters");
  }

  let base = 0;
  let bytes = 0;
  let tokens: Token[] = [];
  for (const token of tokenize(sql)) {
    if (token.text === ";" && isTerminated(tokens)) {
      if (tokens.length > 0) yield { sql: sql.slice(base, token.start), tokens };
      tokens = [];
      bytes = 0;
      continue;
    }
    if (token.kind !== "space" && token.kind !== "comment") {
      if (tokens.length === 0) base = token.start;
      tokens.push({ ...token, start: token.start - base });
    }
    if (tokens.length === 0) continue;
    // D1 would reject the statement as well, but only after all of its tokens were collected.
    bytes += Buffer.byteLength(token.text);
    if (bytes > MAX_STATEMENT_BYTES) throw new HranaError("SQLITE_TOOBIG", "statement too long");
  }
  if (tokens.length > 0) yield { sql: sql.slice(base), tokens };
}

/**
 * Reads the only statement of an SQL text.
 *
 * @param sql - SQL text of an `execute` request or batch step.
 * @returns The statement. A trailing semicolon and comments around it are permitted.
 * @throws {@link HranaError} `SQL_NO_STATEMENT` or `SQL_MANY_STATEMENTS` if there is not exactly
 * one statement, or any error of {@link splitStatements}.
 */
export function parseSingleStatement(sql: string): SqlStatement {
  const statements = splitStatements(sql);
  const first = statements.next();
  if (first.done) {
    throw new HranaError("SQL_NO_STATEMENT", "The SQL text contains no statement");
  }
  if (!statements.next().done) {
    throw new HranaError("SQL_MANY_STATEMENTS", "The SQL text contains more than one statement");
  }
  return first.value;
}
