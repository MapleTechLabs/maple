// Display labels for the coded dimensions.
//
// `Intl.DisplayNames` is the whole implementation: the browser already ships the
// CLDR region and language tables, so shipping our own map would be a few KB of
// data that goes stale. Both are constructed lazily and memoized, because
// constructing one per row is the expensive part, not the lookup.
import { WEB_ANALYTICS_UNSET } from "@maple/domain/query-engine"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

/**
 * The empty-referrer group. "Direct" is what every analytics product calls it,
 * even though the bucket also covers internal navigation and Referrer-Policy
 * suppression — a longer, truer label would not fit a 12px row.
 */
export const referrerLabel = (host: string): string => (host === WEB_ANALYTICS_UNSET ? "Direct" : host)

/** A referrer that is Google's search results (`www.google.de`), not another Google product. */
export const isGoogleSearchHost = (host: string): boolean =>
	/^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/u.test(host)

/** The untagged group of a `utm_*` dimension. */
export const utmLabel = (value: string): string => (value === WEB_ANALYTICS_UNSET ? "Not set" : value)

const displayNames = (type: "region" | "language"): Intl.DisplayNames | undefined =>
	Option.getOrUndefined(
		Option.liftThrowable(() => new Intl.DisplayNames(undefined, { type, fallback: "none" }))(),
	)

let regionNames: Intl.DisplayNames | undefined | null = null

let languageNames: Intl.DisplayNames | undefined | null = null

const LETTER_A = 0x41

/**
 * `DE` → `🇩🇪`, or `undefined` for anything that is not a region code.
 *
 * Only well-formed two-letter codes reach the flag path; the gateway already
 * rejects anything else (`derive_country` in apps/ingest/src/main.rs), but a
 * stray value must render as itself rather than as mojibake.
 */
export const countryFlag = (code: string): string | undefined => {
	if (!/^[A-Za-z]{2}$/.test(code)) return undefined
	return String.fromCodePoint(
		...Arr.map(Array.from(Str.toUpperCase(code)), (char) =>
			Num.sum(
				0x1f1e6,
				Num.subtract(
					Option.getOrElse(Str.charCodeAt(char, 0), () => LETTER_A),
					LETTER_A,
				),
			),
		),
	)
}

/** `DE` → `Germany`, falling back to the raw code where CLDR has no entry. */
export const countryName = (code: string): string => {
	if (regionNames === null) regionNames = displayNames("region")
	if (!/^[A-Za-z]{2}$/.test(code)) return code
	const upper = Str.toUpperCase(code)
	return regionNames?.of(upper) ?? upper
}

/** `DE` → `🇩🇪 Germany`, falling back to the raw code where CLDR has no entry. */
export const countryLabel = (code: string): string => {
	const flag = countryFlag(code)
	if (!flag) return code
	return `${flag} ${countryName(code)}`
}

/** `en-US` → `American English`, falling back to the raw tag. */
export const languageLabel = (tag: string): string => {
	if (languageNames === null) languageNames = displayNames("language")
	// `of` throws on a structurally invalid tag; the SDK forwards
	// navigator.language verbatim, so one can arrive.
	return Option.getOrElse(Option.liftThrowable(() => languageNames?.of(tag))(), () => tag) ?? tag
}
