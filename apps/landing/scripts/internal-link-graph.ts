/** Audit the actual static output, including generated routes and localized links. */
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const dist = join(import.meta.dirname, "../dist")
const site = "https://maple.dev"
const read = (file: string) => readFileSync(join(dist, file), "utf8")
const locations = (xml: string) =>
	Array.from(xml.matchAll(/<loc>(.*?)<\/loc>/g), (match) => new URL(match[1]))

const pages = new Map(
	locations(read("sitemap-index.xml"))
		.flatMap((index) => locations(read(index.pathname)))
		.map(({ pathname }) => [pathname, { links: new Set<string>(), sources: new Set<string>() }]),
)
if (!pages.has("/")) throw new Error("Missing homepage in sitemap. Run the landing build first.")

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const issues: string[] = []
const isAsset = (path: string) => statSync(join(dist, path), { throwIfNoEntry: false })?.isFile()

// llms.txt links directly to HTML, Markdown and downloads, including the extensionless CLI installer.
for (const [, href] of read("llms.txt").matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) {
	const url = new URL(href)
	if (url.origin === site && !pages.has(url.pathname) && !isAsset(url.pathname))
		issues.push(`/llms.txt — missing or noncanonical link ${url.pathname}`)
}

const fragments: { from: string; to: URL }[] = []
const ids = new Map<string, Set<string>>()
const titles = new Map<string, string>()
const descriptions = new Map<string, string>()
for (const [path, page] of pages) {
	const html = read(join(path, "index.html"))
	const fail = (message: string) => issues.push(`${path} — ${message}`)
	const anchors = new Set<string>()
	ids.set(path, anchors)
	let templateDepth = 0
	let headings = 0
	let title = ""
	let description = ""
	let canonical = ""
	// Parse HTML so an iframe's srcdoc or an example in a code block doesn't contribute links or headings.
	new HTMLRewriter()
		.on("head title", {
			text(chunk) {
				title += chunk.text
			},
		})
		.on('meta[name="description"]', {
			element(el) {
				description = el.getAttribute("content") ?? ""
			},
		})
		.on('meta[name="robots"]', {
			element(el) {
				if (/\b(noindex|none)\b/i.test(el.getAttribute("content") ?? ""))
					fail("blocked by robots meta")
			},
		})
		.on('link[rel="canonical"]', {
			element(el) {
				canonical = el.getAttribute("href") ?? ""
			},
		})
		.on("h1", {
			element() {
				headings++
			},
		})
		.on("nav, header, footer", {
			element(el) {
				templateDepth++
				el.onEndTag(() => {
					templateDepth--
				})
			},
		})
		.on("[id]", {
			element(el) {
				anchors.add(el.getAttribute("id")!)
			},
		})
		.on("link[hreflang]", {
			element(el) {
				const href = el.getAttribute("href") ?? ""
				if (!href.startsWith(site + "/") || !pages.has(href.slice(site.length)))
					fail(`missing translation ${href}`)
			},
		})
		.on("a[href]", {
			element(el) {
				const url = new URL(el.getAttribute("href")!, site + path)
				if (url.origin !== site) return
				const target = pages.get(url.pathname)
				if (!target) {
					if (!isAsset(url.pathname)) fail(`missing or noncanonical link ${url.pathname}`)
					return
				}
				if (url.hash) fragments.push({ from: path, to: url })
				if (url.pathname === path) return
				page.links.add(url.pathname)
				if (templateDepth === 0) target.sources.add(path)
			},
		})
		.transform(html)
	if (headings !== 1) fail(`found ${headings} H1s`)
	if (canonical !== site + path) fail(`wrong canonical ${canonical}`)
	for (const [label, value, seen] of [
		["title", title.trim(), titles],
		["description", description.trim(), descriptions],
	] as const) {
		if (!value) fail(`missing ${label}`)
		else if (seen.has(value)) fail(`same ${label} as ${seen.get(value)}`)
		seen.set(value, path)
	}
	for (const [, json] of html.matchAll(
		/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g,
	)) {
		const data: unknown = JSON.parse(json, (key: string, value: unknown) => {
			if (
				["url", "item", "mainEntityOfPage", "@id"].includes(key) &&
				typeof value === "string" &&
				value.startsWith(site + "/")
			) {
				const target = new URL(value).pathname
				if (!pages.has(target) && !isAsset(target))
					fail(`missing or noncanonical structured data URL ${value}`)
			}
			return value
		})
		if (!isRecord(data)) continue
		if (data.mainEntityOfPage !== undefined && data.mainEntityOfPage !== canonical)
			fail("article URL differs from canonical")
		if (data["@type"] === "BreadcrumbList") {
			if (!Array.isArray(data.itemListElement)) {
				fail("breadcrumb list has no itemListElement array")
				continue
			}
			const crumbs: readonly unknown[] = data.itemListElement
			const trail = new Set<string>()
			for (const crumb of crumbs) {
				if (!isRecord(crumb) || typeof crumb.item !== "string") {
					fail("missing breadcrumb URL")
					continue
				}
				if (trail.has(crumb.item)) fail("duplicate breadcrumb URL")
				trail.add(crumb.item)
			}
		}
	}
}

for (const { from, to } of fragments) {
	if (!ids.get(to.pathname)?.has(decodeURIComponent(to.hash.slice(1))))
		issues.push(`${from} — missing anchor ${to.pathname}${to.hash}`)
}

// A Map iterates in insertion order, so the first visit is the shortest path from home.
const depth = new Map([["/", 0]])
for (const [path, level] of depth) {
	for (const target of pages.get(path)!.links) if (!depth.has(target)) depth.set(target, level + 1)
}
for (const path of pages.keys()) if (!depth.has(path)) issues.push(`${path} — unreachable from home`)

if (process.argv.includes("--json")) {
	console.log(
		JSON.stringify({
			pages: Array.from(pages, ([path, page]) => ({
				path,
				depth: depth.get(path),
				links: [...page.links],
				contextualSources: [...page.sources],
			})),
			issues,
		}),
	)
} else {
	console.log(
		`${pages.size} sitemap pages, ${depth.size} reachable, maximum depth ${Math.max(...depth.values())}, ${issues.length} issues`,
	)
	for (const issue of issues) console.error(issue)
}
if (issues.length > 0) process.exitCode = 1
