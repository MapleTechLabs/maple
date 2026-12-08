import { pipe, String as Str } from "effect"

/**
 * Escape a string for inclusion inside a single-quoted ClickHouse literal.
 * Matches `@maple-dev/effect-orm/sql`'s `escapeClickHouseString` without pulling
 * the ORM SQL compiler into browser bundles.
 */
export const escapeClickHouseString = (value: string): string =>
	pipe(
		value,
		Str.replace(/\\/g, "\\\\"),
		Str.replace(/'/g, "\\'"),
		Str.replace(/;/g, "\\x3B"),
		Str.replace(/__PARAM_/g, "\\x5F_PARAM_"),
	)
