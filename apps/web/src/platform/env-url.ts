import { String as Str, Option } from "effect"

/** A configured URL env var, trimmed and without a trailing slash; `undefined` when unset or blank. */
export const envUrl = (configured: string | undefined): string | undefined => {
	const trimmed = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(configured), Str.trim))
	return trimmed === undefined || trimmed.length === 0 ? undefined : Str.replace(/\/$/, "")(trimmed)
}
