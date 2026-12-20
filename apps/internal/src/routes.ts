/**
 * The dashboard's routes as plain data: the Worker maps a request to one of these, then serves it.
 * Unknown paths, unknown feature keys and other methods are `NotFound`.
 */
import { Array as Arr, Option, String as Str } from "effect"
import { FEATURES, type FeatureKey, WINDOWS, type WindowDays } from "./model.ts"

export const DEFAULT_WINDOW: WindowDays = 30

export type Route =
	| { readonly _tag: "Inventory"; readonly window: WindowDays }
	| { readonly _tag: "Feature"; readonly key: FeatureKey; readonly window: WindowDays }
	| { readonly _tag: "Collect" }
	| { readonly _tag: "NotFound" }

const NOT_FOUND: Route = { _tag: "NotFound" }

/** `?window=7|30|90`; anything else is the default. */
export const parseWindow = (raw: string | null): WindowDays =>
	Option.getOrElse(
		Arr.findFirst(WINDOWS, (days) => raw !== null && `${days}` === Str.trim(raw)),
		() => DEFAULT_WINDOW,
	)

const featureKey = (raw: string): Option.Option<FeatureKey> =>
	Option.map(
		Arr.findFirst(FEATURES, (feature) => feature.key === raw),
		(feature) => feature.key,
	)

const FEATURE_PATH = /^\/feature\/([a-z0-9_]+)\/?$/

/**
 * `fetchSite` is the `Sec-Fetch-Site` header. The admin POST needs `same-origin`: a cross-site or
 * same-site request, or one without the header, cannot fire a collection with a staff cookie.
 */
export const routeOf = (method: string, url: URL, fetchSite: string | null = null): Route => {
	const path = url.pathname
	const window = parseWindow(url.searchParams.get("window"))
	if (method === "GET" || method === "HEAD") {
		if (path === "/") return { _tag: "Inventory", window }
		return Option.match(
			Option.flatMap(
				Option.flatMapNullishOr(Str.match(FEATURE_PATH)(path), (m) => m[1]),
				featureKey,
			),
			{ onNone: () => NOT_FOUND, onSome: (key): Route => ({ _tag: "Feature", key, window }) },
		)
	}
	if (method === "POST" && path === "/admin/collect" && fetchSite === "same-origin") {
		return { _tag: "Collect" }
	}
	return NOT_FOUND
}

/**
 * Every response's headers. No script runs and nothing loads from elsewhere; inline styles are
 * allowed because each page carries its stylesheet in one `<style>`.
 */
export const SECURITY_HEADERS = {
	"content-security-policy":
		"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"x-frame-options": "DENY",
	"cache-control": "private, no-store",
	"cross-origin-opener-policy": "same-origin",
	"cross-origin-resource-policy": "same-origin",
	"strict-transport-security": "max-age=31536000; includeSubDomains",
} as const

export const HTML_CONTENT_TYPE = "text/html; charset=utf-8"
