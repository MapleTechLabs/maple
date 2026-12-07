import { String as Str } from "effect"

/** Escape ClickHouse `LIKE` / `ILIKE` metacharacters (`\`, `%`, `_`) so the needle matches literally. */
export const likeLiteral = (value: string): string => Str.replace(/[\\%_]/g, "\\$&")(value)

/** Substring `LIKE` / `ILIKE` pattern matching `value` literally anywhere in a column. */
export const likeContains = (value: string): string => `%${likeLiteral(value)}%`
