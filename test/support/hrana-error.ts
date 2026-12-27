import { expect } from "vitest";
import { HranaError, type HranaErrorCode } from "../../src/errors";

/** Asserts that a function throws, or a promise rejects with, a HranaError with the given code. */
export async function expectHranaError(action: () => unknown, code: HranaErrorCode): Promise<void> {
  let err: unknown;
  try {
    await action();
  } catch (caught) {
    err = caught;
  }
  expect(err).toBeInstanceOf(HranaError);
  expect((err as HranaError).code).toBe(code);
}
