import { Array as Arr, Hash, Option, String as Str } from "effect"
import { PARAM_TEMPLATE } from "@/route/parser"
import { pathTemplateOf } from "@/route/routers"

/** What `firstSegmentOnly` puts in place of the rest of a path. */
const REST_TEMPLATE = ":path"

/** A path no route reads: its first segment only, the rest may be customer data. */
const firstSegmentOnly = (pathname: string): string => {
	const segments = Arr.filter(Str.split("/")(pathname), Str.isNonEmpty)
	const [first] = segments
	return first === undefined ? "/" : `/${first}${segments.length > 1 ? `/${REST_TEMPLATE}` : ""}`
}

/** Stands in for `:id` when re-reading a template: ids are UUIDs, names any string. */
const PARAM_PROBE = "00000000-0000-4000-8000-000000000000"

/**
 * `pathname` when it is already a route's template (`/alerts/rules/:id`), as when the session SDK
 * sanitizes a stored URL again: `:id` fails a UUID param, so the probe is parsed instead, and the
 * result must give back exactly `pathname`.
 */
const alreadyTemplate = (pathname: string): Option.Option<string> => {
	const segments = Str.split("/")(pathname)
	return Arr.contains(segments, PARAM_TEMPLATE)
		? Option.filter(
				pathTemplateOf(
					Arr.join(
						Arr.map(segments, (s) => (s === PARAM_TEMPLATE ? PARAM_PROBE : s)),
						"/",
					),
				),
				(template) => template === pathname,
			)
		: Option.none()
}

// Every network row, replay meta event and span URL is sanitized, and a route scan takes ~10 ms,
// so it runs once per path. Keyed by a hash, so the cache holds no path text. A hash can collide,
// so a cached template is used only when it fits the path's own segments.
const MAX_CACHED_PATHS = 500
const templates = new Map<number, Option.Option<string>>()

/** `template` could be `pathname`'s: same literals in the same places, `:id` where an id stands. */
const fits = (template: string, pathname: string): boolean => {
	const templateSegments = Str.split("/")(template)
	const pathSegments = Str.split("/")(pathname)
	return (
		templateSegments.length === pathSegments.length &&
		Arr.every(Arr.zip(templateSegments, pathSegments), ([t, p]) => t === PARAM_TEMPLATE || t === p)
	)
}

const templateOf = (pathname: string): Option.Option<string> => {
	const key = Hash.string(pathname)
	const cached = templates.get(key)
	if (
		cached !== undefined &&
		Option.match(cached, { onNone: () => true, onSome: (template) => fits(template, pathname) })
	)
		return cached
	const template = Option.orElse(pathTemplateOf(pathname), () => alreadyTemplate(pathname))
	if (templates.size >= MAX_CACHED_PATHS) templates.clear()
	templates.set(key, template)
	return template
}

const appPathOf = (pathname: string): string =>
	// Already a fallback (`/services/:path`): a route could read `:path` as a name, so it stays as is.
	Arr.contains(Str.split("/")(pathname), REST_TEMPLATE)
		? firstSegmentOnly(pathname)
		: Option.getOrElse(templateOf(pathname), () => firstSegmentOnly(pathname))

/**
 * A URL as Maple's own telemetry keeps it: origin and the route's path template, so sub-pages stay
 * literal (`/settings/billing`) and ids read as `:id` (`/services/:id`). Queries (filters, search
 * text) and fragments are customer data and are dropped. Another origin's path (the API, Clerk, a
 * CDN) is no app route, so it keeps only its first segment. Sanitizing twice gives the same URL.
 */
export const makeSelfTelemetryUrlSanitizer =
	(appOrigin: string) =>
	(url: string): string => {
		if (!URL.canParse(url)) return "[url]"
		const parsed = new URL(url)
		const path =
			parsed.origin === appOrigin ? appPathOf(parsed.pathname) : firstSegmentOnly(parsed.pathname)
		return `${parsed.origin}${path}`
	}
