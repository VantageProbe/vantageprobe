/** The code Postgres gave an error (its SQLSTATE), or '' when the error is not one of its own. */
const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '');

/** The statement would fail again, because of a value in it: bad data, a broken rule of the schema, something too large for an index. */
export const aboutTheData = (e: unknown): boolean => /^(22|23|54)/.test(codeOf(e));

/** Another transaction was in the way; the same work succeeds on a second try. */
export const inTheWay = (e: unknown): boolean => ['40001', '40P01'].includes(codeOf(e));

/** It took longer than a statement may, or the code tripped over what it read: other rows can still go through. */
export const aboutTheseRows = (e: unknown): boolean =>
  aboutTheData(e) || codeOf(e) === '57014' || e instanceof TypeError || e instanceof RangeError;
