import { Buffer } from "node:buffer";
import { HranaError } from "../errors";
import type { SqlSource } from "../hrana/protocol";

/** Maximum size of a single stored SQL text. */
export const MAX_STORED_SQL_BYTES = 2_000_000;

/** Maximum size of all SQL texts that one pipeline stores at the same time. */
export const MAX_TOTAL_STORED_SQL_BYTES = 16 * 1024 * 1024;

/** SQL texts that a pipeline stores. They exist only until the end of the HTTP request. */
export class StoredSql {
  readonly #texts = new Map<number, string>();
  #totalBytes = 0;

  /**
   * Stores an SQL text.
   *
   * @param sqlId - ID that the client chose.
   * @param sql - SQL text to store.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the ID is in use, or `STORED_SQL_TOO_LARGE` if
   * the text exceeds {@link MAX_STORED_SQL_BYTES} or all texts together exceed
   * {@link MAX_TOTAL_STORED_SQL_BYTES}.
   */
  store(sqlId: number, sql: string): void {
    if (this.#texts.has(sqlId)) {
      throw new HranaError("PROTOCOL_ERROR", `The SQL text ID ${sqlId} is in use`);
    }
    const bytes = Buffer.byteLength(sql);
    if (bytes > MAX_STORED_SQL_BYTES) {
      throw new HranaError(
        "STORED_SQL_TOO_LARGE",
        `A stored SQL text is limited to ${MAX_STORED_SQL_BYTES} bytes`,
      );
    }
    if (this.#totalBytes + bytes > MAX_TOTAL_STORED_SQL_BYTES) {
      throw new HranaError(
        "STORED_SQL_TOO_LARGE",
        `All stored SQL texts together are limited to ${MAX_TOTAL_STORED_SQL_BYTES} bytes`,
      );
    }
    this.#texts.set(sqlId, sql);
    this.#totalBytes += bytes;
  }

  /**
   * Deletes an SQL text. As the protocol requires, unknown IDs are ignored.
   *
   * @param sqlId - ID that the client chose.
   */
  close(sqlId: number): void {
    const sql = this.#texts.get(sqlId);
    if (sql === undefined) return;
    this.#texts.delete(sqlId);
    this.#totalBytes -= Buffer.byteLength(sql);
  }

  /**
   * Returns the text of an SQL source.
   *
   * @param source - SQL text, or the ID of a stored one.
   * @returns The SQL text.
   * @throws {@link HranaError} `STORED_SQL_NOT_FOUND` if it refers to an unknown ID.
   */
  resolve(source: SqlSource): string {
    if ("sql" in source) return source.sql;
    const sql = this.#texts.get(source.sqlId);
    if (sql === undefined) {
      throw new HranaError("STORED_SQL_NOT_FOUND", `No SQL text is stored with ID ${source.sqlId}`);
    }
    return sql;
  }
}
