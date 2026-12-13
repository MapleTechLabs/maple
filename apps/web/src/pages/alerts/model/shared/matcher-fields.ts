import type { V2AlertSilenceMatchers } from "@maple/domain/http/v2"
import { Number as Num, Schema, Array as Arr, String as Str } from "effect"

export const MatcherField = Schema.Literals(["services", "tags", "environments"])

export type MatcherField = typeof MatcherField.Type

/** The matchers as typed: comma-separated lists. */
export const TypedMatchers = Schema.Struct({
	services: Schema.String,
	tags: Schema.String,
	environments: Schema.String,
})

export type TypedMatchers = typeof TypedMatchers.Type

export const emptyTypedMatchers: TypedMatchers = { services: "", tags: "", environments: "" }

/** Saved matchers as the fields show them. */
export const typedFromMatchers = (matchers: V2AlertSilenceMatchers): TypedMatchers => ({
	services: Arr.join(matchers.services ?? [], ", "),
	tags: Arr.join(matchers.tags ?? [], ", "),
	environments: Arr.join(matchers.environments ?? [], ", "),
})

/** A comma-separated list as its names: trimmed, the empty ones dropped, each once. */
export const splitList = (value: string): ReadonlyArray<string> =>
	Arr.dedupe(Arr.filter(Arr.map(Str.split(value, ","), Str.trim), Str.isNonEmpty))

/** The matchers the fields describe; an empty field is left out. */
export const matchersFromTyped = (typed: TypedMatchers): V2AlertSilenceMatchers => {
	const services = splitList(typed.services)
	const tags = splitList(typed.tags)
	const environments = splitList(typed.environments)
	return {
		...(services.length === 0 ? undefined : { services }),
		...(tags.length === 0 ? undefined : { tags }),
		...(environments.length === 0 ? undefined : { environments }),
	}
}

export const hasMatchers = (matchers: V2AlertSilenceMatchers): boolean =>
	Num.sum(
		Num.sum(
			Num.sum(matchers.rule_ids?.length ?? 0, matchers.services?.length ?? 0),
			matchers.tags?.length ?? 0,
		),
		matchers.environments?.length ?? 0,
	) > 0
