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
// so it runs once per path. Keyed by a hash, so the cache holds no path or query text; a collision
// only gives another route's template, which carries no customer data either.
const MAX_CACHED_PATHS = 500
const templates = new Map<number, string>()

const appPathOf = (pathname: string, search: string): string => {
	// Already a fallback (`/services/:path`): a route could read `:path` as a name, so it stays as is.
	if (Arr.contains(Str.split("/")(pathname), REST_TEMPLATE)) return firstSegmentOnly(pathname)
	const key = Hash.string(`${pathname}?${search}`)
	const cached = templates.get(key)
	if (cached !== undefined) return cached
	const path = Option.getOrElse(
		Option.orElse(pathTemplateOf(pathname, search), () => alreadyTemplate(pathname)),
		() => firstSegmentOnly(pathname),
	)
	if (templates.size >= MAX_CACHED_PATHS) templates.clear()
	templates.set(key, path)
	return path
}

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
			parsed.origin === appOrigin
				? appPathOf(parsed.pathname, parsed.search)
				: firstSegmentOnly(parsed.pathname)
		return `${parsed.origin}${path}`
	}
