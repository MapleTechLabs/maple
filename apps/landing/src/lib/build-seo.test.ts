import { expect, it } from "vitest"
import { renderSitemaps } from "./build-seo.mjs"

const site = "https://example.com"
interface Facts {
	canonical?: string
	alternates?: ReadonlyArray<{ lang: string; url: string }>
	modified?: string
}

const page = (path: string, facts: Facts = {}) => ({
	url: `${site}${path}`,
	facts: { canonical: `${site}${path}`, alternates: [], modified: undefined, ...facts },
})

it("lists canonical pages in order, with their alternates and dates", () => {
	const alternates = [
		{ lang: "x-default", url: `${site}/a/` },
		{ lang: "en", url: `${site}/a/` },
		{ lang: "ja", url: `${site}/ja/a/` },
	]
	const sitemaps = renderSitemaps(site, [
		page("/b/", { modified: "2026-01-02" }),
		page("/a/", { alternates, modified: "2026-01-01" }),
		page("/"),
		page("/ko/a/", { canonical: `${site}/a/` }),
		page("/404/"),
	])
	expect(sitemaps["sitemap-0.xml"].match(/<url>.*?<\/url>/g)).toEqual([
		"<url><loc>https://example.com/</loc></url>",
		'<url><loc>https://example.com/a/</loc><lastmod>2026-01-01T00:00:00.000Z</lastmod><xhtml:link rel="alternate" hreflang="en" href="https://example.com/a/"/><xhtml:link rel="alternate" hreflang="ja" href="https://example.com/ja/a/"/></url>',
		"<url><loc>https://example.com/b/</loc><lastmod>2026-01-02T00:00:00.000Z</lastmod></url>",
	])
	expect(sitemaps["sitemap-index.xml"]).toContain("<lastmod>2026-01-02T00:00:00.000Z</lastmod>")
})

it("fails without the home page", () => {
	expect(() => renderSitemaps(site, [page("/a/")])).toThrow("lacks https://example.com/")
})

it("fails when one sitemap cannot hold every page", () => {
	const pages = [page("/"), ...Array.from({ length: 50_000 }, (_, index) => page(`/p${index}/`))]
	expect(() => renderSitemaps(site, pages)).toThrow("50001 URLs")
	expect(() => renderSitemaps(site, pages.slice(0, 50_000))).not.toThrow()
})
