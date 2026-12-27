import { HranaError } from "../errors";
import type { Token } from "./lexer";
import type { SqlStatement } from "./statement";

/** Kind of a transaction or savepoint control statement. `COMMIT` and `END` are the same. */
export type TransactionCommand =
  "begin" | "commit" | "rollback" | "savepoint" | "release" | "rollback_to";

const CONTROL_KEYWORDS = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);

/** Reads the tokens of a transaction control statement from left to right. */
class TokenReader {
  #index = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  get isDone(): boolean {
    return this.#index >= this.tokens.length;
  }

  /** Reports whether the next token is the given keyword. */
  peek(keyword: string): boolean {
    return this.tokens[this.#index]?.keyword === keyword;
  }

  /** Consumes the next token if it is one of the given keywords. */
  accept(...keywords: string[]): boolean {
    if (!keywords.some((keyword) => this.peek(keyword))) return false;
    this.#index++;
    return true;
  }

  /** Consumes the next token if it can be a name. */
  acceptName(): boolean {
    const kind = this.tokens[this.#index]?.kind;
    if (kind !== "word" && kind !== "quoted" && kind !== "string") return false;
    this.#index++;
    return true;
  }
}

function parse(reader: TokenReader): TransactionCommand | null {
  if (reader.accept("BEGIN")) {
    reader.accept("DEFERRED", "IMMEDIATE", "EXCLUSIVE");
    // SQLite permits a name after TRANSACTION. `@libsql/client` sends `BEGIN TRANSACTION READONLY`.
    if (reader.accept("TRANSACTION")) reader.acceptName();
    return "begin";
  }
  if (reader.accept("COMMIT", "END")) {
    if (reader.accept("TRANSACTION")) reader.acceptName();
    return "commit";
  }
  if (reader.accept("ROLLBACK")) {
    // ROLLBACK [TRANSACTION [name]] [TO [SAVEPOINT] name]
    if (reader.accept("TRANSACTION") && !reader.peek("TO")) reader.acceptName();
    if (!reader.accept("TO")) return "rollback";
    reader.accept("SAVEPOINT");
    return reader.acceptName() ? "rollback_to" : null;
  }
  if (reader.accept("SAVEPOINT")) return reader.acceptName() ? "savepoint" : null;
  reader.accept("RELEASE");
  reader.accept("SAVEPOINT");
  return reader.acceptName() ? "release" : null;
}

/**
 * Recognizes transaction control statements.
 *
 * D1 refuses to run them, so the execution engine has to map them onto `DB.batch()`.
 *
 * @param statement - Statement to classify.
 * @returns The command, or `null` if the statement does not control a transaction.
 * @throws {@link HranaError} `SQL_PARSE_ERROR` if the statement starts like a transaction control
 * statement but is malformed.
 */
export function parseTransactionCommand({ tokens }: SqlStatement): TransactionCommand | null {
  const first = tokens[0];
  if (first === undefined || !CONTROL_KEYWORDS.has(first.keyword)) return null;
  const reader = new TokenReader(tokens);
  const command = parse(reader);
  if (command === null || !reader.isDone) {
    throw new HranaError("SQL_PARSE_ERROR", `Malformed ${first.keyword} statement`);
  }
  return command;
}
