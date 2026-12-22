import { Match, Option, pipe, Array as Arr, String as Str } from "effect"
import { isUrlPathRedacted, redactedAsTemplate, wholeRedaction } from "@maple/domain/attribute-redaction"
import { currentThenDeprecated, deprecatedThenCurrent } from "@maple/domain/semconv"
import { normalizeSpanKind } from "./span-kind"
import { TONE_TEXT } from "./tone"

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const
type HttpMethod = (typeof HTTP_METHODS)[number]

export interface HttpInfo {
	method: string
	route: string | null
	statusCode: number | null
	isError: boolean
	kind: "client" | "server"
	/** The sender hid the request's path and no route or template names it (`route` is the host). */
	isPathRedacted: boolean
}

export interface HttpSpanInput {
	spanName: string
	spanAttributes?: Record<string, string>
	/** OTel span kind in either stored spelling (`Client`, `SPAN_KIND_CLIENT`); authoritative when present. */
	spanKind?: string
}

const isHttpMethod = (s: string): s is HttpMethod => HTTP_METHODS.includes(Str.toUpperCase(s) as HttpMethod)

/**
 * Reads the first of `keys` whose value is present and non-blank. Some emitters send
 * `http.request.method: ""` or `http.route: ""`; treating those as absent stops
 * `getHttpInfo` from rendering an empty method badge or a blank route.
 */
const attr = (attrs: Record<string, string>, ...keys: string[]): Option.Option<string> => {
	for (const key of keys) {
		const value = attrs[key]
		if (value != null && Str.trim(value) !== "") return Option.some(value)
	}
	return Option.none()
}

/** A route attribute; one the sender hid whole (`url.template: [REDACTED]`) names no route. */
const routeAttr = (attrs: Record<string, string>, key: string): Option.Option<string> =>
	Option.filter(attr(attrs, key), (value) => Option.isNone(wholeRedaction(value)))

const nonEmpty = (s: string): Option.Option<string> => (Str.trim(s) !== "" ? Option.some(s) : Option.none())

const tryParseUrl = Option.liftThrowable((s: string) => new URL(s))

const parseUrlHostPath = (raw: string): Option.Option<string> =>
	pipe(
		tryParseUrl(raw),
		Option.map((u) => `${u.host}${u.pathname}`),
	)

const parseUrlHost = (raw: string): Option.Option<string> =>
	pipe(
		tryParseUrl(raw),
		Option.map((u) => u.host),
		Option.flatMap(nonEmpty),
	)

interface NameInfo {
	method: string
	routeHint: Option.Option<string>
}

const parseSpanName = (name: string): Option.Option<NameInfo> => {
	const parts = Str.split(" ")(name)
	return Match.value(parts).pipe(
		Match.when(
			(p): p is [string, string, ...string[]] =>
				p.length >= 2 && (p[0] === "http.server" || p[0] === "http.client"),
			([, method, ...rest]) =>
				Option.some<NameInfo>({
					method,
					routeHint: rest.length > 0 ? Option.some(Arr.join(rest, " ")) : Option.none(),
				}),
		),
		Match.when(
			(p): p is [string, string, ...string[]] => p.length >= 2 && isHttpMethod(p[0]),
			([method, ...rest]) =>
				Option.some<NameInfo>({
					method: Str.toUpperCase(method),
					routeHint: Option.some(Arr.join(rest, " ")),
				}),
		),
		Match.when(
			(p): p is [string] => p.length === 1 && isHttpMethod(p[0]),
			([method]) =>
				Option.some<NameInfo>({
					method: Str.toUpperCase(method),
					routeHint: Option.none(),
				}),
		),
		Match.orElse(() => Option.none<NameInfo>()),
	)
}

const clientRouteFromAttrs = (
	attrs: Record<string, string>,
	isPathRedacted: boolean,
): Option.Option<string> => {
	const fullUrl = attr(attrs, ...currentThenDeprecated("http.url"))
	const host = pipe(
		fullUrl,
		Option.flatMap(parseUrlHost),
		Option.orElse(() =>
			pipe(
				attr(attrs, ...currentThenDeprecated("net.peer.name")),
				Option.map((h) => Str.replace(/^https?:\/\//, "")(h)),
				Option.flatMap(nonEmpty),
			),
		),
	)
	// `url.template` (`/repos/{owner}/{repo}`) names the route without the path's values.
	const template = routeAttr(attrs, "url.template")
	if (Option.isSome(template))
		return Option.some(
			Option.match(host, { onNone: () => template.value, onSome: (h) => `${h}${template.value}` }),
		)
	// A hidden path leaves the host (`api.github.com`, not `api.github.com/%5BREDACTED%5D`), else the root.
	if (isPathRedacted) return Option.some(Option.getOrElse(host, () => "/"))

	// Prefer parsing url.full / http.url first — new URL() reliably strips the scheme.
	// Some emitters put a scheme into server.address, which would otherwise leak through.
	const fromFullUrl = pipe(fullUrl, Option.flatMap(parseUrlHostPath))
	if (Option.isSome(fromFullUrl)) return fromFullUrl

	const path = attr(attrs, ...currentThenDeprecated("http.target"))
	if (Option.isSome(host) && Option.isSome(path)) return Option.some(`${host.value}${path.value}`)
	return path
}

const serverRouteFromAttrs = (
	attrs: Record<string, string>,
	isPathRedacted: boolean,
): Option.Option<string> =>
	isPathRedacted
		? // A hidden path names no route: the host if the span has one, else the root.
			Option.some(
				Option.getOrElse(
					pipe(
						attr(attrs, ...currentThenDeprecated("net.peer.name")),
						Option.map((h) => Str.replace(/^https?:\/\//, "")(h)),
						Option.flatMap(nonEmpty),
					),
					() => "/",
				),
			)
		: attr(attrs, ...deprecatedThenCurrent("http.target"))

const routeFromAttrs = (
	attrs: Record<string, string>,
	isClient: boolean,
	isPathRedacted: boolean,
): Option.Option<string> =>
	pipe(
		routeAttr(attrs, "http.route"),
		Option.orElse(() =>
			isClient
				? clientRouteFromAttrs(attrs, isPathRedacted)
				: serverRouteFromAttrs(attrs, isPathRedacted),
		),
	)

/**
 * Extract HTTP span info from a span's name, attributes, and (when known) OTel kind.
 * Handles multiple OTel conventions:
 * - Standard: `http.method`, `http.route`, `http.status_code`
 * - New semconv: `http.request.method`, `url.path`, `url.full`, `server.address`, `http.response.status_code`
 * - Span name patterns: `http.server GET /path`, `http.client GET https://host/path`, `GET /path`, bare `GET`
 *
 * Server spans render path-only (e.g. `/v1/spans`). Client spans render host+path
 * (e.g. `api.tinybird.co/v1/spans`) so the destination service is visible.
 *
 * Takes the span object so `spanKind` always rides along — the hierarchy query rewrites
 * span names (`http.client GET` → `GET /path`), which would otherwise hide the client
 * kind and collapse the route to path-only.
 */
export function getHttpInfo({ spanName, spanAttributes, spanKind }: HttpSpanInput): HttpInfo | null {
	const attrs = spanAttributes ?? {}

	// A real OTel span.kind is authoritative. Fall back to the name/url.full heuristic
	// only when the kind is absent or non-HTTP (INTERNAL/PRODUCER/CONSUMER).
	const kind: "client" | "server" = Match.value(normalizeSpanKind(spanKind)).pipe(
		Match.when("CLIENT", () => "client" as const),
		Match.when("SERVER", () => "server" as const),
		Match.orElse(() => (Str.startsWith("http.client ")(spanName) ? "client" : "server")),
	)
	// server spans can legitimately emit url.full too, but if they do we still want to
	// fall back to host+path composition.
	const useClientRoute =
		kind === "client" || Option.isSome(attr(attrs, ...currentThenDeprecated("http.url")))
	const nameInfo = parseSpanName(spanName)

	const method = pipe(
		attr(attrs, ...deprecatedThenCurrent("http.method")),
		Option.orElse(() =>
			pipe(
				nameInfo,
				Option.flatMap((n) => nonEmpty(n.method)),
			),
		),
	)
	if (Option.isNone(method)) return null

	const isPathRedacted =
		Option.isNone(routeAttr(attrs, "http.route")) &&
		// Only a client route reads `url.template`, so only there does it name the hidden path.
		!(useClientRoute && Option.isSome(routeAttr(attrs, "url.template"))) &&
		isUrlPathRedacted(attrs)
	const route = pipe(
		routeFromAttrs(attrs, useClientRoute, isPathRedacted),
		Option.orElse(() =>
			pipe(
				nameInfo,
				Option.flatMap((n) => n.routeHint),
				Option.map((hint) => Option.getOrElse(parseUrlHostPath(hint), () => hint)),
			),
		),
		// A partly hidden path keeps its visible parts: `api.x.com/users/{redacted}/repos`.
		Option.map(redactedAsTemplate),
		Option.getOrNull,
	)

	// `attr` skips blanks: projected attribute maps carry every key, absent ones as "".
	const statusCode = pipe(
		attr(attrs, ...deprecatedThenCurrent("http.status_code")),
		Option.map((raw) => {
			const code = parseInt(raw, 10)
			return Number.isNaN(code) || code === 0 ? null : code
		}),
		Option.getOrNull,
	)

	return {
		method: Str.toUpperCase(method.value),
		route,
		statusCode,
		isError: statusCode != null && statusCode >= 500,
		kind,
		isPathRedacted,
	}
}

/**
 * Raw hex per HTTP method for badge fills under white labels (each clears 4.5:1).
 * Badges and the mobile app derive from these; chart lines use `HTTP_METHOD_SERIES_COLORS`.
 */
export const HTTP_METHOD_HEX: Record<string, string> = {
	GET: "#096ACB",
	POST: "#B74D00",
	PUT: "#11813C",
	PATCH: "#776959",
	DELETE: "#C22823",
	HEAD: "#776959",
	OPTIONS: "#5A5248",
} satisfies Record<string, string>

/**
 * The same hues for chart series, each 3:1 or better on the canvas of both themes. POST has no
 * token: a burnt orange, off the primary amber, that reads on white and on a dark card.
 */
export const HTTP_METHOD_SERIES_COLORS: Record<string, string> = {
	GET: "var(--chart-p50)",
	POST: "oklch(0.6 0.158 50)",
	PUT: "var(--severity-info)",
	PATCH: "var(--severity-trace)",
	DELETE: "var(--severity-error)",
	HEAD: "var(--severity-trace)",
	OPTIONS: "var(--muted-foreground)",
} satisfies Record<string, string>

// The `--color-http-*` tokens in tokens.css carry the HTTP_METHOD_HEX values (`check:tokens` keeps
// them equal). Literals because Tailwind's JIT scanner can't see class names built from templates.
export const HTTP_METHOD_COLORS: Record<string, string> = {
	GET: "bg-http-get",
	POST: "bg-http-post",
	PUT: "bg-http-put",
	PATCH: "bg-http-patch",
	DELETE: "bg-http-delete",
	HEAD: "bg-http-head",
	OPTIONS: "bg-http-options",
} satisfies Record<string, string>

/** HTTP status → tone: 5xx is critical, 4xx a warning, everything else quiet. */
export function httpStatusTone(code: number | null | undefined): "crit" | "warn" | "neutral" {
	if (code == null || !Number.isFinite(code)) return "neutral"
	if (code >= 500) return "crit"
	if (code >= 400) return "warn"
	return "neutral"
}

/** A status code's text class: the tone, else redirects muted and successes info. */
export const httpStatusTextClass = (code: number): string => {
	const tone = httpStatusTone(code)
	if (tone !== "neutral") return TONE_TEXT[tone]
	return code >= 300 ? "text-chart-p50" : TONE_TEXT.info
}
