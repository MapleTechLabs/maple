import { Array as Arr, Option, String as Str } from "effect"
import { pathTemplateOf } from "@/route/routers"

/** A path no route reads: its first segment only, the rest may be customer data. */
const firstSegmentOnly = (pathname: string): string => {
	const segments = Arr.filter(Str.split("/")(pathname), Str.isNonEmpty)
	const [first] = segments
	return first === undefined ? "/" : `/${first}${segments.length > 1 ? "/:path" : ""}`
}

/**
 * A URL as Maple's own telemetry keeps it: origin and the route's path template, so sub-pages stay
 * literal (`/settings/billing`) and ids read as `:id` (`/services/:id`). Queries (filters, search
 * text) and fragments are customer data and are dropped.
 */
export const sanitizeSelfTelemetryUrl = (url: string): string => {
	if (!URL.canParse(url)) return "[url]"
	const parsed = new URL(url)
	const path = Option.getOrElse(pathTemplateOf(parsed.pathname, parsed.search), () =>
		firstSegmentOnly(parsed.pathname),
	)
	return `${parsed.origin}${path}`
}
