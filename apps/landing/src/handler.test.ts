import { describe, expect, it } from "vitest"
import { handleRequest } from "./handler"
import { String as Str } from "effect"

/**
 * A stand-in for the Workers Assets binding: a path → body map with the same
 * content-type sniffing the real layer does, answering 404 for anything else.
 */
const assets = (files: Record<string, string>) => ({
	fetch: async (request: Request): Promise<Response> => {
		const { pathname } = new URL(request.url)
		// Workers Assets (auto-trailing-slash) sends a directory page's bare path to its slash form.
		if (!Str.endsWith("/")(pathname) && `${pathname}/index.html` in files) {
			return new Response(null, { status: 307, headers: { Location: `${pathname}/` } })
		}
		// Workers Assets resolves a directory request to its index.html.
		const resolved =
			Str.endsWith("/")(pathname) && !(pathname in files) ? `${pathname}index.html` : pathname
		const body = files[resolved]
		if (body === undefined) return new Response(null, { status: 404 })
		const type = Str.endsWith(".md")(resolved)
			? "text/markdown; charset=utf-8"
			: Str.endsWith(".html")(resolved)
				? "text/html; charset=utf-8"
				: "application/octet-stream"
		return new Response(body, { status: 200, headers: { "Content-Type": type } })
	},
})

const env = {
	ASSETS: assets({
		"/index.html": "<html>home</html>",
		"/index.md": "# Maple\n",
		"/pricing/index.html": "<html>pricing</html>",
		"/pricing.md": "# Pricing\n",
		"/blog/post/index.html": "<html>post</html>",
		"/privacy/index.html": "<html>privacy</html>",
		"/cli/install": "#!/bin/sh\n",
		"/_astro/app.js": "console.log(1)",
		"/404.html": "<html>not found</html>",
		"/docs/404/index.html": "<html>docs not found</html>",
		"/docs/reference/api/index.html": "<html>api</html>",
		"/ja/compare/x/index.html":
			'<link rel="canonical" href="https://maple.dev/ja/compare/x/"><html>翻訳</html>',
		"/ja/guides/y/index.html":
			'<link rel="canonical" href="https://maple.dev/guides/y/"><html>english</html>',
	}),
}

const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"

const get = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
	handleRequest(new Request(`https://maple.dev${path}`, { headers, ...init }), env.ASSETS)

describe("markdown twin negotiation and Link headers", () => {
	it("advertises Link and Vary: Accept only for routes with an existing .md twin", async () => {
		const home = await get("/", { Accept: BROWSER_ACCEPT })
		expect(home.status).toBe(200)
		expect(home.headers.get("Vary")).toBe("Accept")
		expect(home.headers.get("Link")).toBe(
			'<https://maple.dev/index.md>; rel="alternate"; type="text/markdown"',
		)

		const pricing = await get("/pricing/", { Accept: BROWSER_ACCEPT })
		expect(pricing.status).toBe(200)
		expect(pricing.headers.get("Vary")).toBe("Accept")
		expect(pricing.headers.get("Link")).toBe(
			'<https://maple.dev/pricing.md>; rel="alternate"; type="text/markdown"',
		)

		const pricingRedirect = await get("/pricing", { Accept: BROWSER_ACCEPT })
		expect(pricingRedirect.status).toBe(308)
		expect(pricingRedirect.headers.get("Location")).toBe("/pricing/")
		expect(pricingRedirect.headers.get("Vary")).toBe("Accept")
		expect(pricingRedirect.headers.get("Link")).toBeNull()
	})

	it("omits Link and Vary: Accept on routes without a .md twin", async () => {
		for (const path of ["/blog/post/", "/privacy/", "/docs/reference/api/", "/cli/install"]) {
			const res = await get(path, { Accept: BROWSER_ACCEPT })
			expect(res.status, path).toBe(200)
			expect(res.headers.get("Link"), path).toBeNull()
			expect(res.headers.get("Vary"), path).toBeNull()
		}

		const blogRedirect = await get("/blog/post", { Accept: BROWSER_ACCEPT })
		expect(blogRedirect.status).toBe(308)
		expect(blogRedirect.headers.get("Location")).toBe("/blog/post/")
		expect(blogRedirect.headers.get("Vary")).toBeNull()
		expect(blogRedirect.headers.get("Link")).toBeNull()

		const markdownAskWithoutTwin = await get("/blog/post/", { Accept: "text/markdown" })
		expect(markdownAskWithoutTwin.status).toBe(200)
		expect(markdownAskWithoutTwin.headers.get("Content-Type")).toContain("text/html")
		expect(markdownAskWithoutTwin.headers.get("Link")).toBeNull()
		expect(markdownAskWithoutTwin.headers.get("Vary")).toBeNull()
	})

	it("serves the .md twin directly when Accept: text/markdown is requested", async () => {
		const res = await get("/pricing/", { Accept: "text/markdown" })
		expect(res.status).toBe(200)
		expect(res.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
		expect(res.headers.get("Vary")).toBe("Accept")
		expect(await res.text()).toBe("# Pricing\n")
	})

	it("omits Link and Vary: Accept on static extension assets", async () => {
		const js = await get("/_astro/app.js", { Accept: "*/*" })
		expect(js.status).toBe(200)
		expect(js.headers.get("Link")).toBeNull()
		expect(js.headers.get("Vary")).toBeNull()
	})
})

describe("untranslated locale pages", () => {
	it("serves a translated page as is without bogus markdown headers", async () => {
		const res = await get("/ja/compare/x/", { Accept: BROWSER_ACCEPT })
		expect(res.status).toBe(200)
		expect(await res.text()).toContain("翻訳")
		expect(res.headers.get("Link")).toBeNull()
		expect(res.headers.get("Vary")).toBeNull()
	})

	it("redirects untranslated locale fallback pages to their canonical English URL", async () => {
		const res = await get("/ja/guides/y/?ref=nav", { Accept: BROWSER_ACCEPT })
		expect(res.status).toBe(301)
		expect(res.headers.get("Location")).toBe("/guides/y/?ref=nav")
		expect(res.headers.get("Link")).toBeNull()
		expect(res.headers.get("Vary")).toBeNull()
	})
})

describe("redirects", () => {
	it("permanently redirects internal visitor 404 paths in one hop", async () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["/contact-us", "/contact/"],
			["/contact-us/", "/contact/"],
			["/contact-us?ref=footer", "/contact/?ref=footer"],
			["/contact-us.md", "/contact.md"],
			["/about-us", "/about/"],
			["/about-us/", "/about/"],
			["/about-us.md", "/about.md"],
		]
		for (const [from, expected] of cases) {
			const res = await get(from, { Accept: BROWSER_ACCEPT })
			expect(res.status, from).toBe(301)
			expect(res.headers.get("Location"), from).toBe(expected)
		}
	})

	it("permanently redirects /login to the external sign-in URL without adding a trailing slash", async () => {
		for (const [from, expected] of [
			["/login", "https://app.maple.dev/sign-in"],
			["/login/", "https://app.maple.dev/sign-in"],
			["/login?utm_source=search", "https://app.maple.dev/sign-in?utm_source=search"],
		] as const) {
			const res = await get(from, { Accept: BROWSER_ACCEPT })
			expect(res.status, from).toBe(301)
			expect(res.headers.get("Location"), from).toBe(expected)
		}
	})
})

describe("redirects", () => {
	it("redirects /docs/sdks/overview.md to /docs/instrumentation.md", async () => {
		const res = await get("/docs/sdks/overview.md", { Accept: "text/markdown" })
		expect(res.status).toBe(301)
		expect(res.headers.get("Location")).toBe("/docs/instrumentation.md")
	})
})

describe("404 handling", () => {
	it("returns a markdown 404 with recovery links to non-browser clients", async () => {
		const acceptHeaders: ReadonlyArray<Record<string, string>> = [
			{ Accept: "*/*" },
			{},
			{ Accept: "text/markdown" },
		]
		for (const headers of acceptHeaders) {
			const response = await get("/some-path-that-does-not-exist", headers)
			expect(response.status).toBe(404)
			expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
			expect(response.headers.get("Vary")).toBe("Accept")
			const body = await response.text()
			expect(body).toContain("/some-path-that-does-not-exist")
			expect(body).toContain("https://maple.dev/llms.txt")
			expect(body).toContain("https://maple.dev/sitemap-index.xml")
			expect(body).toContain("https://maple.dev/openapi.json")
		}
	})
})
