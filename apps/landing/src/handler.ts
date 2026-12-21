import { API_ORIGIN } from "./lib/agent-resources"
import { REDIRECTS } from "./lib/redirects"
import { Array as Arr, Record as Rec, String as Str } from "effect"

export interface AssetsBinding {
	readonly fetch: (request: Request) => Promise<Response>
}

/**
 * Every citable page ships a markdown twin at `<path>.md` (see
 * `src/lib/page-markdown.ts`). A client can ask for it two ways: by URL suffix,
 * which is a plain static asset and needs nothing from this worker, or by
 * `Accept: text/markdown` on the HTML URL, which is what this handles.
 *
 * The header must name `text/markdown` *literally*. Every browser's Accept ends
 * in a catch-all wildcard, so treating a wildcard as a match would serve
 * markdown to every human visitor.
 */
const wantsMarkdown = (request: Request): boolean => Str.includes("text/markdown")(acceptHeader(request))

/**
 * Browsers always name `text/html`; `curl`, SDK HTTP clients, and agents send
 * `*\/*` or nothing. That difference picks the 404 representation: an HTML
 * page for a person, a short markdown note for everything else.
 */
const acceptsHtml = (request: Request): boolean => {
	const accept = acceptHeader(request)
	return Str.includes("text/html")(accept) || Str.includes("application/xhtml+xml")(accept)
}

const acceptHeader = (request: Request): string => Str.toLowerCase(request.headers.get("Accept") ?? "")

/** `/pricing` → `/pricing.md`; `/docs/x/y/` → `/docs/x/y.md`; `/` → `/index.md`. Extensions opt out. */
export const markdownTwin = (pathname: string): string | null => {
	const path = Str.replace(/\/+$/, "")(pathname) || "/"
	if (path === "/") return "/index.md"
	if (/\.[a-z0-9]+$/i.test(path)) return null
	return `${path}.md`
}

/**
 * Paths that belong to the API, not the website. Nothing under them exists
 * here, and a client hitting them is a program expecting JSON — so the 404
 * uses the API's error envelope and says where the API actually lives.
 */
const API_PATH = /^\/(api|v1|v2|rpc|mcp)(\/|$)/
export const isApiPath = (pathname: string): boolean => API_PATH.test(pathname)

/**
 * Mirrors `v2RouteNotFoundBody` from `@maple/domain/http/v2` (see
 * `handler.test.ts`, which asserts the two agree). Hand-written here because the
 * domain module drags Effect Schema into a worker whose entire job is header
 * negotiation; the API worker documents what that costs at startup.
 */
export const apiNotFoundBody = (method: string, pathname: string, origin: string) => ({
	error: {
		_tag: "@maple/http/v2/RouteNotFoundError",
		type: "not_found_error",
		code: "route_not_found",
		title: "No such route",
		message: `No route matches ${Str.toUpperCase(method)} ${pathname} on ${origin}, which serves the Maple website. The Maple API is at ${API_ORIGIN} — reference: ${API_ORIGIN}/v2/docs, OpenAPI: ${origin}/openapi.json, MCP server: ${API_ORIGIN}/mcp.`,
		retryable: false,
		recovery: "fix_request",
	},
})

/** Docs paths get the docs 404 (search and docs nav); everything else the site one. */
const notFoundPage = async (url: URL, assets: AssetsBinding): Promise<Response> => {
	if (Str.startsWith("/docs/")(url.pathname)) {
		const docs = await assets.fetch(new Request(new URL("/docs/404/", url)))
		if (docs.ok) return docs
	}
	return assets.fetch(new Request(new URL("/404.html", url)))
}

/** The markdown 404: what was asked for, and where to look instead. */
export const notFoundMarkdown = (pathname: string, origin: string): string =>
	Arr.join(
		[
			"# 404 — Not found",
			"",
			`There is no page at \`${pathname}\` on ${origin}.`,
			"",
			"## Where to look next",
			"",
			`- [Site index for agents](${origin}/llms.txt) — every section of the site with its markdown URL`,
			`- [Sitemap](${origin}/sitemap-index.xml)`,
			`- [Documentation](${origin}/docs.md) · [Full docs, single file](${origin}/llms-full.txt)`,
			`- [Pricing](${origin}/pricing.md) · [Changelog](${origin}/changelog.md) · [Roadmap](${origin}/roadmap.md)`,
			`- [API reference](${API_ORIGIN}/v2/docs) · [OpenAPI spec](${origin}/openapi.json) · [MCP server manifest](${origin}/.well-known/mcp.json)`,
			`- [About](${origin}/about.md) · [Contact](${origin}/contact.md)`,
			"",
			"Append `.md` to a docs URL, or send `Accept: text/markdown`, on supported pages to receive Markdown.",
			"",
		],
		"\n",
	)

const MARKDOWN_TYPE = "text/markdown; charset=utf-8"

const withHeaders = (response: Response, set: Record<string, string>): Response => {
	const headers = new Headers(response.headers)
	for (const [name, value] of Rec.toEntries(set)) headers.set(name, value)
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** RFC 8288 alternate link, so a client that got HTML can find the markdown without guessing. */
const alternateLink = (twinUrl: URL): string => `<${twinUrl}>; rel="alternate"; type="text/markdown"`

const EXTERNAL_URL = /^https?:\/\//i

/**
 * The moved page's new URL, query kept, or null. `/docs/api` and `/docs/api/` both match. Internal
 * pages are served at `/path/`, so the slash goes on here: one hop, not a 301 then a 308. External
 * destinations are kept verbatim.
 */
export const movedTo = (url: URL): string | null => {
	const target = REDIRECTS.get(Str.replace(/(.)\/+$/, "$1")(url.pathname))
	if (target === undefined) return null
	if (EXTERNAL_URL.test(target)) return `${target}${url.search}`
	const page = markdownTwin(target) === null || Str.endsWith("/")(target) ? target : `${target}/`
	return `${page}${url.search}`
}

const LOCALE_PATH = /^\/(ja|ko)\//
const CANONICAL = /<link\b[^>]*\brel="canonical"[^>]*\bhref="([^"]+)"/

/**
 * A `/ja/` or `/ko/` page with no translation is the English page under locale chrome, and
 * declares the English URL canonical (`Layout.astro`). Search engines index the copy anyway,
 * so it is sent to the page it names. Null when the page is its own canonical.
 */
export const fallbackCanonical = (pathname: string, html: string): string | null => {
	const href = CANONICAL.exec(html)?.[1]
	if (href === undefined) return null
	const canonical = new URL(href, "https://maple.dev").pathname
	const trim = Str.replace(/\/+$/, "")
	return trim(canonical) === trim(pathname) ? null : canonical
}

/**
 * Check whether the `.md` twin actually exists in `assets`. Uses `HEAD` so no
 * body is transferred in production, and cancels any body a mock binding sends.
 * Workers Assets with SPA not-found handling can answer a missing asset with
 * `200 text/html`, so `Content-Type` is the real existence test.
 */
const isMarkdownResponse = (response: Response): boolean =>
	response.ok && response.headers.get("Content-Type")?.includes("text/markdown") === true

const hasMarkdownTwin = async (twinUrl: URL, assets: AssetsBinding): Promise<boolean> => {
	const res = await assets.fetch(new Request(twinUrl, { method: "HEAD" }))
	await res.body?.cancel()
	return isMarkdownResponse(res)
}

/**
 * Serve one request over the assets: the markdown twin when asked for, the
 * asset itself, or the representation of "not found" the caller can use.
 */
export const handleRequest = async (request: Request, assets: AssetsBinding): Promise<Response> => {
	const url = new URL(request.url)
	const twin = markdownTwin(url.pathname)
	const twinUrl = twin ? new URL(twin, url) : null

	let twinExists: boolean | undefined
	if (twinUrl && wantsMarkdown(request)) {
		const candidate = await assets.fetch(new Request(twinUrl, request))
		if (isMarkdownResponse(candidate)) return withHeaders(candidate, { Vary: "Accept" })
		await candidate.body?.cancel()
		twinExists = false
	}

	const moved = movedTo(url)
	if (moved !== null) return new Response(null, { status: 301, headers: { Location: moved } })

	const [assetResponse, hasTwin] = await Promise.all([
		assets.fetch(request),
		twinUrl
			? twinExists !== undefined
				? Promise.resolve(twinExists)
				: hasMarkdownTwin(twinUrl, assets)
			: Promise.resolve(false),
	])
	// Workers Assets answers `/pricing` with a 307 to `/pricing/`. A temporary redirect
	// keeps both URLs in Google's index; a permanent one folds them into the canonical.
	if (assetResponse.status === 307) {
		const redirect = new Response(null, { status: 308, headers: assetResponse.headers })
		// A markdown request never gets here when a twin exists, so a shared cache must not replay this to one.
		return hasTwin ? withHeaders(redirect, { Vary: "Accept" }) : redirect
	}
	const isHtml = assetResponse.headers.get("Content-Type")?.includes("text/html") === true
	if (assetResponse.ok && isHtml && LOCALE_PATH.test(url.pathname)) {
		const html = await assetResponse.text()
		const canonical = fallbackCanonical(url.pathname, html)
		if (canonical !== null) {
			const redirect = new Response(null, {
				status: 301,
				headers: { Location: `${canonical}${url.search}` },
			})
			return hasTwin ? withHeaders(redirect, { Vary: "Accept" }) : redirect
		}
		const page = new Response(html, assetResponse)
		return hasTwin && twinUrl ? withHeaders(page, { Vary: "Accept", Link: alternateLink(twinUrl) }) : page
	}
	// Vary and advertise the alternate only on paths that actually have a `.md` twin.
	// Putting them on hashed assets or routes without twins splits caches and sends crawlers to 404s.
	if (assetResponse.status !== 404) {
		return hasTwin && twinUrl
			? withHeaders(assetResponse, { Vary: "Accept", Link: alternateLink(twinUrl) })
			: assetResponse
	}

	if (isApiPath(url.pathname)) {
		return Response.json(apiNotFoundBody(request.method, url.pathname, url.origin), {
			status: 404,
			headers: { Vary: "Accept", "Cache-Control": "no-store" },
		})
	}

	if (!acceptsHtml(request)) {
		return new Response(notFoundMarkdown(url.pathname, url.origin), {
			status: 404,
			headers: {
				"Content-Type": MARKDOWN_TYPE,
				Vary: "Accept",
				"X-Content-Type-Options": "nosniff",
			},
		})
	}

	// Deliberately *not* `new Request(url, request)`: the ASSETS.fetch above has
	// already consumed the body stream, so re-deriving from `request` throws
	// `Body has already been used` and the runtime answers 500. That is invisible
	// for GETs (no body) and turned every POST to an unknown path into a 500.
	const notFound = await notFoundPage(url, assets)
	return withHeaders(new Response(notFound.body, { status: 404, headers: notFound.headers }), {
		Vary: "Accept",
	})
}
