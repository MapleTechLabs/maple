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

describe("untranslated locale pages", () => {
	it("serves a translated page as is", async () => {
		const res = await get("/ja/compare/x/", { Accept: BROWSER_ACCEPT })
		expect(res.status).toBe(200)
		expect(await res.text()).toContain("翻訳")
		expect(res.headers.get("Vary")).toBe("Accept")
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
