/**
 * The first string `code` (SQLSTATE or a Node error code such as `ECONNREFUSED`) on the error or its
 * `cause` chain. Drizzle wraps driver errors in an error without a code and keeps the original as
 * `cause`. Operator commands print only this: pg messages and error objects can carry host and
 * connection details. The daily-counts rebuild also reads it to tell which failures to retry.
 */
export function errorCode(err: unknown): string | undefined {
  let current = err;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code;
    current = cause;
  }
  return undefined;
}
