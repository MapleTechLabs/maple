// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The silence form's rules: when it ends, what it matches, and what it still lacks. */
import { MAX_ALERT_SILENCE_DURATION_MS } from "@maple/domain/http"
import { V2AlertSilenceMatchers } from "@maple/domain/http/v2"
import { zonedDateParts, zonedPartsToEpochMs } from "@maple/query-client/datetime"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { shortZoneName } from "../../../kit/timezone-zones"
import { hasMatchers, MatcherField } from "../model/shared/matcher-fields"

export const SilenceDuration = Schema.Literals(["1h", "4h", "morning", "custom"])
export type SilenceDuration = typeof SilenceDuration.Type

export const ScopeField = MatcherField
export type ScopeField = MatcherField

const Chips = Schema.Array(Schema.String)

/** What the silence covers: fixed by the page that opened it, or picked as chips (the hub's "New silence"). */
export const Scope = Schema.Union([
	Schema.TaggedStruct("Fixed", { label: Schema.String, matchers: V2AlertSilenceMatchers }),
	Schema.TaggedStruct("Typed", { services: Chips, tags: Chips, environments: Chips }),
])
export type Scope = typeof Scope.Type
export type TypedScope = Extract<Scope, { readonly _tag: "Typed" }>

export const NO_CHIPS: TypedScope = { _tag: "Typed", services: [], tags: [], environments: [] }

/** What each chips input offers before anything is typed: the names the org's rules already use. */
export type ScopeSuggestions = Readonly<Record<ScopeField, ReadonlyArray<string>>>

/** The form's fields a rule reads. */
export type SilenceForm = Readonly<{
	scope: Scope
	reason: string
	duration: SilenceDuration
	/** The custom end, as a `datetime-local` input holds it (`2026-11-06T18:30`), in `timeZone`. */
	until: string
	timeZone: string
	/** The wall clock when the dialog opened: a custom end is checked against it. */
	nowMs: number
	/** A save was tried on an incomplete form: each field left out says so. */
	isShowingErrors: boolean
}>

const HOUR_MS = Num.multiply(60, 60_000)
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

/** A `datetime-local` value read as a wall clock in `timeZone`. */
export const parseLocalDateTime = (value: string, timeZone: string): Option.Option<number> => {
	const match = LOCAL_DATE_TIME.exec(value)
	if (match === null) return Option.none()
	const [year, month, day, hour, minute] = Arr.map(match.slice(1), Number)
	if (
		year === undefined ||
		month === undefined ||
		day === undefined ||
		hour === undefined ||
		minute === undefined
	)
		return Option.none()
	return Option.some(zonedPartsToEpochMs({ year, month, day, hour, minute, second: 0 }, timeZone))
}

/** When a silence picked at `nowMs` ends; none for a custom end that is missing, past, or over 30 days out. */
export const silenceEndMs = (
	duration: SilenceDuration,
	until: string,
	nowMs: number,
	timeZone: string,
): Option.Option<number> => {
	switch (duration) {
		case "1h":
			return Option.some(Num.sum(nowMs, HOUR_MS))
		case "4h":
			return Option.some(Num.sum(nowMs, Num.multiply(4, HOUR_MS)))
		case "morning": {
			// The next 09:00 on the viewer's wall clock: this morning's if it is still ahead.
			const today = zonedDateParts(nowMs, timeZone)
			const at = (day: number) =>
				zonedPartsToEpochMs({ ...today, day, hour: 9, minute: 0, second: 0 }, timeZone)
			return Option.some(at(today.day) > nowMs ? at(today.day) : at(Num.increment(today.day)))
		}
		case "custom":
			return Option.filter(
				parseLocalDateTime(until, timeZone),
				(endMs) => endMs > nowMs && Num.subtract(endMs, nowMs) <= MAX_ALERT_SILENCE_DURATION_MS,
			)
	}
}

/** The matchers the form describes; a field without chips is left out, and none mean nothing to save yet. */
export const matchersOf = (scope: Scope): V2AlertSilenceMatchers => {
	if (scope._tag === "Fixed") return scope.matchers
	const services = scope.services.length === 0 ? {} : { services: scope.services }
	const tags = scope.tags.length === 0 ? {} : { tags: scope.tags }
	const environments = scope.environments.length === 0 ? {} : { environments: scope.environments }
	return { ...services, ...tags, ...environments }
}

/** The zone the custom end is read in, as the viewer knows it at that end ("CET", then "CEST" past the change). */
export const endZoneLabel = (form: Pick<SilenceForm, "until" | "timeZone" | "nowMs">): string =>
	shortZoneName(
		form.timeZone,
		Option.getOrElse(parseLocalDateTime(form.until, form.timeZone), () => form.nowMs),
	)

/** Why a typed custom end cannot be used, or none when it can; an empty one waits for a tried save. */
export const untilError = (form: SilenceForm): Option.Option<string> => {
	if (form.duration !== "custom") return Option.none()
	if (form.until === "") return form.isShowingErrors ? Option.some("Pick a date and time") : Option.none()
	return Option.match(parseLocalDateTime(form.until, form.timeZone), {
		onNone: () => Option.some("Pick a date and time"),
		onSome: (endMs) =>
			endMs <= form.nowMs
				? Option.some("Pick a time in the future")
				: Num.subtract(endMs, form.nowMs) > MAX_ALERT_SILENCE_DURATION_MS
					? Option.some("A silence can last at most 30 days")
					: Option.none(),
	})
}

/** A silence always says why: the reason shows on its row and on the pages it covers. */
export const reasonError = (reason: string): Option.Option<string> =>
	Str.isEmpty(Str.trim(reason)) ? Option.some("Add a reason") : Option.none()

export const scopeError = (scope: Scope): Option.Option<string> =>
	hasMatchers(matchersOf(scope))
		? Option.none()
		: Option.some("Add at least one service, environment or tag")

/** Ready to save: a reason, something to match and an end that is ahead and within 30 days. */
export const isFormReady = (form: SilenceForm): boolean =>
	Str.isNonEmpty(Str.trim(form.reason)) &&
	hasMatchers(matchersOf(form.scope)) &&
	Option.isSome(silenceEndMs(form.duration, form.until, form.nowMs, form.timeZone))
