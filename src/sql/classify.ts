import type { Token } from "./lexer";
import type { SqlStatement } from "./statement";

/** What a statement does, as far as this decides how to run it on D1. */
export interface StatementClass {
  /**
   * - `read`: `SELECT`, `VALUES`, `PRAGMA`, `EXPLAIN`, or `WITH` followed by a query.
   * - `write`: `INSERT`, `REPLACE`, `UPDATE` or `DELETE`, also after `WITH`.
   * - `other`: schema changes, and anything that is not recognized.
   */
  readonly kind: "read" | "write" | "other";
  /** Whether the statement can set the last inserted row ID. */
  readonly isInsert: boolean;
  /** Whether a `write` has a `RETURNING` clause of its own, rather than inside parentheses. */
  readonly hasReturning: boolean;
}

const READ_KEYWORDS = new Set(["SELECT", "VALUES", "PRAGMA", "EXPLAIN"]);
const WRITE_KEYWORDS = new Set(["INSERT", "REPLACE", "UPDATE", "DELETE"]);

/** Returns the index after the parenthesis that closes the one at `open`, or -1. */
function skipParentheses(tokens: readonly Token[], open: number): number {
  if (tokens[open]?.text !== "(") return -1;
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const text = tokens[i]?.text;
    if (text === "(") depth++;
    else if (text === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Returns the index of the statement that follows a `WITH` clause, or -1 if it is malformed. */
function findWithBody(tokens: readonly Token[]): number {
  let i = tokens[1]?.keyword === "RECURSIVE" ? 2 : 1;
  for (;;) {
    const name = tokens[i++];
    if (name?.kind !== "word" && name?.kind !== "quoted" && name?.kind !== "string") return -1;
    if (tokens[i]?.text === "(") {
      i = skipParentheses(tokens, i);
      if (i === -1) return -1;
    }
    if (tokens[i++]?.keyword !== "AS") return -1;
    if (tokens[i]?.keyword === "NOT") i++;
    if (tokens[i]?.keyword === "MATERIALIZED") i++;
    i = skipParentheses(tokens, i);
    if (i === -1) return -1;
    if (tokens[i]?.text !== ",") return i;
    i++;
  }
}

function hasTopLevelReturning(tokens: readonly Token[]): boolean {
  let depth = 0;
  for (const { text, keyword } of tokens) {
    if (text === "(") depth++;
    else if (text === ")") depth--;
    else if (depth === 0 && keyword === "RETURNING") return true;
  }
  return false;
}

/**
 * Determines how a statement has to be run on D1.
 *
 * @param statement - Statement other than transaction control.
 * @returns Its class. Malformed statements count as `other`, so that SQLite reports the error.
 */
export function classifyStatement({ tokens }: SqlStatement): StatementClass {
  const main = tokens[0]?.keyword === "WITH" ? tokens[findWithBody(tokens)] : tokens[0];
  const keyword = main?.keyword ?? "";
  if (WRITE_KEYWORDS.has(keyword)) {
    return {
      kind: "write",
      isInsert: keyword === "INSERT" || keyword === "REPLACE",
      hasReturning: hasTopLevelReturning(tokens),
    };
  }
  const kind = READ_KEYWORDS.has(keyword) ? "read" : "other";
  return { kind, isInsert: false, hasReturning: false };
}
