import { HranaError } from "../errors";
import type { NamedArg, SqlArg } from "../hrana/protocol";
import type { SqlStatement } from "./statement";

/** A value that `D1PreparedStatement.bind()` accepts. */
export type D1Param = null | number | string | Uint8Array;

/** A statement whose parameters are ready for `db.prepare(sql).bind(...params)`. */
export interface BoundStatement {
  readonly sql: string;
  readonly params: D1Param[];
}

/** Maximum number of distinct parameters in a statement, which is also their highest number. */
export const MAX_PARAMETERS = 100;

function toD1Param(value: SqlArg): D1Param {
  switch (value.type) {
    case "null":
      return null;
    case "integer": {
      const number = Number(value.value);
      if (!Number.isSafeInteger(number)) {
        throw new HranaError(
          "INTEGER_OVERFLOW",
          `Integer argument ${value.value} is outside the supported 53-bit range`,
        );
      }
      return number;
    }
    default:
      return value.value;
  }
}

/**
 * Returns the SQL expression that reads a bound parameter.
 *
 * D1 binds every JavaScript number as `REAL`, which would make `5 / 2` evaluate to `2.5`, so
 * integers need a cast. The cast alone would give the expression `INTEGER` affinity and change the
 * result of comparisons with `TEXT` columns. A function result has no affinity, like a parameter.
 */
function parameterExpression(index: number, value: SqlArg): string {
  return value.type === "integer" ? `ifnull(CAST(?${index} AS INTEGER),0)` : `?${index}`;
}

/** Resolves named parameters and records which arguments were used. */
class NamedArgs {
  readonly #values = new Map<string, SqlArg>();
  readonly #unused = new Set<string>();

  constructor(args: readonly NamedArg[]) {
    for (const { name, value } of args) {
      if (this.#values.has(name)) {
        throw new HranaError("ARGS_INVALID", `Named argument "${name}" is specified twice`);
      }
      this.#values.set(name, value);
      this.#unused.add(name);
    }
  }

  /** Finds the value of a parameter by its exact name, or else by its name without the prefix. */
  resolve(parameter: string): SqlArg {
    const key = [parameter, parameter.slice(1)].find((name) => this.#values.has(name));
    const value = key === undefined ? undefined : this.#values.get(key);
    if (key === undefined || value === undefined) {
      throw new HranaError("ARGS_INVALID", `Missing argument for parameter ${parameter}`);
    }
    this.#unused.delete(key);
    return value;
  }

  assertAllUsed(): void {
    const [name] = this.#unused;
    if (name !== undefined) {
      throw new HranaError("ARGS_INVALID", `Named argument "${name}" matches no parameter`);
    }
  }
}

/**
 * Binds Hrana arguments to the parameters of a statement.
 *
 * Named arguments fill the `:name`, `@name` and `$name` parameters. Positional arguments fill the
 * remaining `?` and `?NNN` parameters, which SQLite's rules number independently of the named ones:
 * `?` takes the number after the highest one so far. As in SQLite, `?2` alone expects two arguments.
 *
 * Every parameter is rewritten to a dense `?N` form, in which repeated parameters share one value.
 *
 * @param statement - Statement to bind.
 * @param args - Positional arguments.
 * @param namedArgs - Named arguments. The prefix of their names is optional.
 * @returns The rewritten SQL and the values to bind.
 * @throws {@link HranaError} `ARGS_INVALID` if an argument is missing, unused or duplicated, or if
 * there are more than {@link MAX_PARAMETERS} parameters. `INTEGER_OVERFLOW` if an integer is outside
 * the 53-bit range.
 *
 * @example
 * ```ts
 * const statement = parseSingleStatement("SELECT :a, ?, :a");
 * bindParameters(statement, [{ type: "text", value: "x" }], [{ name: "a", value: { type: "null" } }]);
 * // { sql: "SELECT ?1, ?2, ?1", params: [null, "x"] }
 * ```
 */
export function bindParameters(
  statement: SqlStatement,
  args: readonly SqlArg[],
  namedArgs: readonly NamedArg[],
): BoundStatement {
  const named = new NamedArgs(namedArgs);
  const params: D1Param[] = [];
  const expressions = new Map<string, string>();
  let highestNumber = 0;
  let sql = "";
  let copiedUntil = 0;

  for (const token of statement.tokens) {
    // SQLite reserves `#NNN` for internal use and reports a syntax error for it.
    if (token.kind !== "variable" || token.text.startsWith("#")) continue;

    let key = token.text;
    let value: SqlArg | undefined;
    if (token.text.startsWith("?")) {
      const number = token.text === "?" ? highestNumber + 1 : Number(token.text.slice(1));
      if (number < 1 || number > MAX_PARAMETERS) {
        throw new HranaError(
          "ARGS_INVALID",
          `Parameter number ${number} is outside the range from 1 to ${MAX_PARAMETERS}`,
        );
      }
      highestNumber = Math.max(highestNumber, number);
      key = `?${number}`;
      value = args[number - 1];
      if (value === undefined) {
        throw new HranaError("ARGS_INVALID", `Missing positional argument ${number}`);
      }
    } else {
      value = named.resolve(token.text);
    }

    let expression = expressions.get(key);
    if (expression === undefined) {
      if (params.length === MAX_PARAMETERS) {
        throw new HranaError(
          "ARGS_INVALID",
          `The statement has more than ${MAX_PARAMETERS} distinct parameters`,
        );
      }
      params.push(toD1Param(value));
      expression = parameterExpression(params.length, value);
      expressions.set(key, expression);
    }
    sql += statement.sql.slice(copiedUntil, token.start);
    // `SELECT?` is valid, but `SELECTifnull(...)` is not.
    if (/[\w$\u0080-\uffff]$/.test(sql.slice(-1))) sql += " ";
    sql += expression;
    copiedUntil = token.start + token.text.length;
  }

  if (args.length > highestNumber) {
    throw new HranaError(
      "ARGS_INVALID",
      `Expected ${highestNumber} positional arguments but received ${args.length}`,
    );
  }
  named.assertAllUsed();
  return { sql: sql + statement.sql.slice(copiedUntil), params };
}
