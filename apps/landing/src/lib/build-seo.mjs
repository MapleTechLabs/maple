/**
 * Build-time checks on the emitted HTML: internal links that would redirect, and the head facts
 * the sitemap has to agree with. Pure functions plus the Astro integration that applies them.
 */
import { escapeHtml } from "@maple/strings"
import * as DateTime from "effect/DateTime"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ANCHOR_HREF = /(<a\b[^>]*?\shref=")([^"]+)(")/g

/**
 * Adds the trailing slash to links that point at a page without one. Pages are served at
 * `/path/`, so `/path` costs a redirect on every click and every crawl.
 */
export const withTrailingSlashes = (html, isPage) =>
	html.replace(ANCHOR_HREF, (match, open, href, close) => {
		if (!href.startsWith("/") || href.startsWith("//")) return match
		const cut = href.search(/[?#]/)
		const pathname = cut === -1 ? href : href.slice(0, cut)
		if (pathname.endsWith("/") || !isPage(pathname)) return match
		return `${open}${pathname}/${cut === -1 ? "" : href.slice(cut)}${close}`
	})

/**
 * Points links at the page their target declares canonical: an untranslated `/ja/` page or a
 * moved-page stub would otherwise cost a redirect per click and per crawl.
 */
export const withCanonicalLinks = (html, canonicalOf) =>
	html.replace(ANCHOR_HREF, (match, open, href, close) => {
		if (!href.startsWith("/") || href.startsWith("//")) return match
		const cut = href.search(/[?#]/)
		const target = canonicalOf(cut === -1 ? href : href.slice(0, cut))
		return target === undefined ? match : `${open}${target}${cut === -1 ? "" : href.slice(cut)}${close}`
	})

const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]

/** The canonical URL, hreflang alternates and last-modified date a page declares in its head. */
export const headFacts = (html) => {
	const links = html.match(/<link\b[^>]*>/g) ?? []
	const canonical = links
		.map((tag) => (attr(tag, "rel") === "canonical" ? attr(tag, "href") : undefined))
		.find(Boolean)
	const alternates = links.flatMap((tag) => {
		const lang = attr(tag, "hreflang")
		const url = attr(tag, "href")
		return attr(tag, "rel") === "alternate" && lang && url ? [{ lang, url }] : []
	})
	const modified =
		/<meta\b[^>]*property="article:modified_time"[^>]*content="([^"]+)"/.exec(html)?.[1] ??
		/"dateModified":"([^"]+)"/.exec(html)?.[1] ??
		/<meta\b[^>]*property="article:published_time"[^>]*content="([^"]+)"/.exec(html)?.[1] ??
		/"datePublished":"([^"]+)"/.exec(html)?.[1]
	return { canonical, alternates, modified }
}

/** Reads the built page behind a URL. */
export const builtPage = (distDir, site, url) => {
	const pathname = url.startsWith(site) ? url.slice(site.length) : new URL(url).pathname
	const file = path.join(distDir, pathname, "index.html")
	return fs.existsSync(file) ? headFacts(fs.readFileSync(file, "utf8")) : undefined
}

const XML = `<?xml version="1.0" encoding="UTF-8"?>`
const SITEMAP_NS = `xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"`
/** The protocol's limit: crawlers may reject a larger file. */
const SITEMAP_MAX_URLS = 50_000

/**
 * The sitemap index and its one sitemap. A page belongs in it when it is its own canonical and is
 * not an error page, with the alternates and date the page declares, so the two cannot disagree.
 * A page with no date of its own gets none, not the build time. `pages` pairs URLs with head facts.
 */
export const renderSitemaps = (site, pages) => {
	const entries = pages
		.filter(({ url, facts }) => !/\/404\/?$/.test(url) && facts.canonical === url)
		.sort((a, b) => (a.url < b.url ? -1 : 1))
		.map(({ url, facts }) => {
			const alternates = facts.alternates.filter(({ lang }) => lang !== "x-default")
			return {
				url,
				links: alternates.length > 1 ? alternates : [],
				lastmod: facts.modified && DateTime.formatIso(DateTime.makeUnsafe(facts.modified)),
			}
		})
	const lastmod = (date) => (date ? `<lastmod>${date}</lastmod>` : "")
	const urls = entries.map(({ url, links, lastmod: date }) => {
		const alternates = links.map(
			(link) => `<xhtml:link rel="alternate" hreflang="${link.lang}" href="${escapeHtml(link.url)}"/>`,
		)
		return `<url><loc>${escapeHtml(url)}</loc>${lastmod(date)}${alternates.join("")}</url>`
	})
	if (entries[0]?.url !== `${site}/`)
		throw new Error(`build-seo: the sitemap lacks ${site}/, so its filter dropped the site`)
	if (entries.length > SITEMAP_MAX_URLS)
		throw new Error(`build-seo: ${entries.length} URLs is over the limit for one sitemap; split it`)
	const newest = entries
		.map((entry) => entry.lastmod)
		.filter(Boolean)
		.sort()
		.at(-1)
	return {
		"sitemap-index.xml": `${XML}<sitemapindex ${SITEMAP_NS}><sitemap><loc>${site}/sitemap-0.xml</loc>${lastmod(newest)}</sitemap></sitemapindex>`,
		"sitemap-0.xml": `${XML}<urlset ${SITEMAP_NS} xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls.join("")}</urlset>`,
	}
}

const htmlFiles = (dir) =>
	fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) return htmlFiles(full)
		return entry.name.endsWith(".html") ? [full] : []
	})

/**
 * Rewrites every built page's internal links to the URL the page is served at, then writes the
 * sitemap from the same pages. Fails the build if it lacks the home page.
 */
export const buildSeo = ({ site }) => ({
	name: "maple:build-seo",
	hooks: {
		"astro:build:done": ({ dir }) => {
			// Asked of the output, not of the route list: locale fallback pages are written without a route.
			const dist = fileURLToPath(dir)
			const seen = new Map()
			const isPage = (pathname) => {
				if (!seen.has(pathname))
					seen.set(pathname, fs.existsSync(path.join(dist, pathname, "index.html")))
				return seen.get(pathname)
			}
			const canonicals = new Map()
			const canonicalOf = (pathname) => {
				if (!canonicals.has(pathname)) {
					const facts = builtPage(dist, site, `${site}${pathname}`)
					const canonical = facts?.canonical ? new URL(facts.canonical).pathname : undefined
					const trim = (value) => value.replace(/\/+$/, "")
					canonicals.set(
						pathname,
						canonical && trim(canonical) !== trim(pathname) ? canonical : undefined,
					)
				}
				return canonicals.get(pathname)
			}
			const pages = []
			for (const file of htmlFiles(dist)) {
				const html = fs.readFileSync(file, "utf8")
				if (path.basename(file) === "index.html") {
					const pathname = path.relative(dist, path.dirname(file)).split(path.sep).join("/")
					pages.push({ url: `${site}/${pathname && `${pathname}/`}`, facts: headFacts(html) })
				}
				// Only advertise Markdown files that were emitted in this build.
				for (const [, href] of html.matchAll(
					/<link\b[^>]*type="text\/markdown"[^>]*href="([^"]+)"/g,
				)) {
					const target = new URL(href, site)
					if (target.origin !== new URL(site).origin) continue
					const stat = fs.statSync(path.join(dist, target.pathname), { throwIfNoEntry: false })
					if (!stat?.isFile() || stat.size === 0) {
						throw new Error(`build-seo: ${file} advertises missing or empty Markdown at ${href}`)
					}
				}
				const fixed = withTrailingSlashes(withCanonicalLinks(html, canonicalOf), isPage)
				if (fixed !== html) fs.writeFileSync(file, fixed)
			}
			for (const [name, xml] of Object.entries(renderSitemaps(site, pages)))
				fs.writeFileSync(path.join(dist, name), xml)
		},
	},
})
