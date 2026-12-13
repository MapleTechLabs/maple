import { Number as Num, Array as Arr, Option, Predicate, Schema, String as Str } from "effect"

/**
 * How telemetry says something was hidden before Maple stored it (docs: "Redaction and privacy").
 *
 * - A hidden value is a marker: `[REDACTED]`, `[REDACTED:<kind>]` (Maple's ingest rules), `REDACTED`
 *   (OTel's spelling for URL credentials and query values) or `<redacted>` (Effect's). A marker
 *   may stand for a whole value or for part of one, like a URL's path.
 * - A removed attribute is named in `maple.redacted.keys`, an array of keys (or one
 *   comma-separated string), so Maple can show it was there without its value.
 */

export const REDACTED_KEYS_ATTRIBUTE = "maple.redacted.keys"

export type RedactionSegment =
	| Readonly<{ _tag: "Text"; text: string }>
	| Readonly<{ _tag: "Redacted"; kind: string | null }>

/**
 * Plain or percent-encoded. The bare OTel spelling counts only in capitals and standing alone, so
 * prose and identifiers (`UNREDACTED`, `FOO-REDACTED`) never match.
 */
const MARKER =
	/(?:\[|%5B)REDACTED(?:(?::|%3A)((?:(?!%5D)[^\]\s])(?:(?!%5D)[^\]]){0,39}))?(?:\]|%5D)|(?:<|%3C)REDACTED(?:>|%3E)|(?<![\p{L}\p{N}_.-])REDACTED(?![\p{L}\p{N}_.-])/giu

/** A kind as written, percent-decoded when it was encoded with the rest of a URL. */
const decodeKind = Option.liftThrowable(decodeURIComponent)

const isBareLowercase = (match: string) => match !== "REDACTED" && Str.toUpperCase(match) === "REDACTED"

/** The value split into text and markers; a value with no marker is one `Text` segment. */
export const redactionSegments = (value: string): ReadonlyArray<RedactionSegment> => {
	// The bare spelling counts only in capitals ("redacted" in a sentence is a word).
	const markers = Arr.filter(
		Arr.fromIterable(Str.matchAll(MARKER)(value)),
		(match) => !isBareLowercase(match[0]),
	)
	const segments: Array<RedactionSegment> = []
	const last = Arr.reduce(markers, 0, (from, match) => {
		// Always set by `matchAll`; older `lib` typings leave it optional.
		const at = match.index ?? from
		if (at > from) segments.push({ _tag: "Text", text: Str.slice(from, at)(value) })
		segments.push({
			_tag: "Redacted",
			kind:
				match[1] === undefined
					? null
					: Str.toLowerCase(Option.getOrElse(decodeKind(match[1]), () => match[1] ?? "")),
		})
		return Num.sum(at, match[0].length)
	})
	if (last < value.length || segments.length === 0)
		segments.push({ _tag: "Text", text: Str.slice(last)(value) })
	return segments
}

export const hasRedaction = (value: string): boolean =>
	Arr.some(redactionSegments(value), (segment) => segment._tag === "Redacted")

/** The whole value is one marker; `null` kind when the marker names none. */
export const wholeRedaction = (value: string): Option.Option<{ readonly kind: string | null }> => {
	const segments = redactionSegments(Str.trim(value))
	const [only] = segments
	return segments.length === 1 && only !== undefined && only._tag === "Redacted"
		? Option.some({ kind: only.kind })
		: Option.none()
}

/** The text with each hidden part as `{redacted}`, as a route template writes a variable. */
export const redactedAsTemplate = (text: string): string =>
	Arr.join(
		Arr.map(redactionSegments(text), (segment) =>
			segment._tag === "Text" ? segment.text : "{redacted}",
		),
		"",
	)

const decodeJsonArray = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))

/** The keys `maple.redacted.keys` names, in order and once each; none when it is absent. */
export const readRedactedKeys = (attributes: Readonly<Record<string, string>>): ReadonlyArray<string> => {
	const raw = Str.trim(attributes[REDACTED_KEYS_ATTRIBUTE] ?? "")
	if (raw === "") return []
	// An array as the gateway stores one (JSON), keeping its strings; else one comma-separated string.
	const listed = Str.startsWith("[")(raw)
		? Arr.filter(
				Option.getOrElse(decodeJsonArray(raw), () => []),
				Predicate.isString,
			)
		: Str.split(raw, ",")
	return Arr.dedupe(Arr.filter(Arr.map(listed, Str.trim), Str.isNonEmpty))
}

/**
 * The keys `maple.redacted.keys` names that arrived without a value. Projected maps carry every key
 * they ask for, absent ones as "", so a blank counts as absent.
 */
export const removedKeysOf = (attributes: Readonly<Record<string, string>>): ReadonlyArray<string> =>
	Arr.filter(readRedactedKeys(attributes), (key) => (attributes[key] ?? "") === "")

const URL_PATH_KEYS = ["url.path", "http.target"]
const URL_FULL_KEYS = ["url.full", "http.url"]

/** A URL's path: past the scheme and host (whose userinfo may hold a credential), before the query. */
const pathOfUrl = (url: string): string =>
	Str.split(Str.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/u, "")(url), "?")[0] ?? ""

const isWhollyHidden = (path: string): boolean =>
	Option.isSome(wholeRedaction(Str.replace(/^\/+/u, "")(path)))

/**
 * The request's whole path is hidden: no attribute shows any of it, and one says it was hidden (a
 * marker for the path, or a path key in `maple.redacted.keys`). A partly hidden path is not.
 */
export const isUrlPathRedacted = (attributes: Readonly<Record<string, string>>): boolean => {
	const paths = [
		...Arr.getSomes(
			Arr.map(URL_FULL_KEYS, (key) => Option.map(Option.fromUndefinedOr(attributes[key]), pathOfUrl)),
		),
		// `http.target` carries the query too; only its path counts here.
		...Arr.getSomes(
			Arr.map(URL_PATH_KEYS, (key) =>
				Option.map(
					Option.fromUndefinedOr(attributes[key]),
					(target) => Str.split(target, "?")[0] ?? "",
				),
			),
		),
	]
	if (Arr.some(paths, (path) => path !== "" && path !== "/" && !isWhollyHidden(path))) return false
	const removed = readRedactedKeys(attributes)
	return Arr.some(paths, isWhollyHidden) || Arr.some(URL_PATH_KEYS, (key) => removed.includes(key))
}
