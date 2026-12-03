/**
 * Load: cold first loads of entry routes (empty cache, new context): JS bytes over the wire (gzip)
 * and decoded, request count, FCP, LCP, time to content and time to interactive. TTI here is the
 * Lighthouse rule without the network part: the end of the last long task before a 5 s window with
 * none, never earlier than FCP or the route's content. Also the static size of each build's entry (index.html scripts and
 * modulepreloads, gzipped), read from dist.
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { gzipSync } from "node:zlib"
import type { Page } from "playwright-core"
import { boardDocument } from "../lib/boards"
import { settle, waitForContent, type ContentCheck } from "../lib/measure"
import { registerDashboard, withPage, type Scenario, type ScenarioContext } from "../lib/scenario"

interface LoadRoute {
	readonly app: "web" | "landing"
	readonly path: string
	readonly content: ContentCheck
}

const ROUTES: ReadonlyArray<LoadRoute> = [
	{ app: "web", path: "/", content: { selector: "[data-chart-plot]", min: 4 } },
	{ app: "web", path: "/services", content: { selector: "[data-list-row]", min: 20 } },
	{ app: "web", path: "/logs", content: { selector: "[role=listitem]", min: 20 } },
	{ app: "web", path: "/traces", content: { selector: "[data-list-row]", min: 20 } },
	{ app: "web", path: "/dashboards/dash_load", content: { selector: "[data-grid-item]", min: 8 } },
	{ app: "landing", path: "/", content: { selector: "h1", min: 1 } },
	{ app: "landing", path: "/pricing/", content: { selector: "h1", min: 1 } },
	{ app: "landing", path: "/features/", content: { selector: "h1", min: 1 } },
]

const QUIET_WINDOW_MS = 5000
const TTI_CAP_MS = 30_000

/** Waits for a long-task-free window of 5 s (page time), up to the cap; returns TTI. */
const timeToInteractive = async (page: Page, fcp: number): Promise<number> => {
	const started = Date.now()
	for (;;) {
		const { lastEnd, now } = await page.evaluate(() => ({
			lastEnd: window.__bench.lastLongTaskEnd(),
			now: performance.now(),
		}))
		if (now - Math.max(lastEnd, fcp) >= QUIET_WINDOW_MS || Date.now() - started > TTI_CAP_MS)
			return Math.max(lastEnd, fcp)
		await page.waitForTimeout(250)
	}
}

const runRoute = (context: ScenarioContext, route: LoadRoute) => {
	const base = route.app === "web" ? context.webUrl : context.landingUrl
	if (base === undefined) return Promise.resolve()
	const name = `${route.app} ${route.path}`
	return withPage(context, name, {}, async (bench) => {
		const scripts = { requests: 0, transferBytes: 0, decodedBytes: 0 }
		const styles = { transferBytes: 0 }
		const pending: Array<Promise<void>> = []
		bench.page.on("requestfinished", (request) => {
			if (!request.url().startsWith(base)) return
			const type = request.resourceType()
			if (type !== "script" && type !== "stylesheet") return
			pending.push(
				request.sizes().then((sizes) => {
					if (type === "stylesheet") {
						styles.transferBytes += sizes.responseBodySize
						return
					}
					scripts.requests++
					scripts.transferBytes += sizes.responseBodySize
				}),
			)
			if (type === "script")
				pending.push(
					request.response().then((response) =>
						response === null
							? undefined
							: response.body().then((body) => {
									scripts.decodedBytes += body.length
								}),
					),
				)
		})
		await bench.page.goto(`${base}${route.path}`)
		const contentAt = await waitForContent(bench.page, route.content)
		const { settledAt } = await settle(bench.page)
		const paints = await bench.page.evaluate(() => ({ fcp: window.__bench.fcp, lcp: window.__bench.lcp }))
		// Not interactive before the route shows its content.
		const tti = await timeToInteractive(bench.page, Math.max(paints.fcp, contentAt))
		const nav = await bench.page.evaluate(() => {
			const entry = performance.getEntriesByType("navigation")[0] as
				| PerformanceNavigationTiming
				| undefined
			return { dcl: entry?.domContentLoadedEventEnd ?? 0, load: entry?.loadEventEnd ?? 0 }
		})
		await Promise.all(pending)
		context.record(name, {
			fcpMs: paints.fcp,
			lcpMs: paints.lcp,
			domContentLoadedMs: nav.dcl,
			contentMs: contentAt,
			settledMs: Math.max(settledAt, contentAt),
			ttiMs: tti,
			jsKbGzip: scripts.transferBytes / 1024,
			jsKbDecoded: scripts.decodedBytes / 1024,
			jsRequests: scripts.requests,
			cssKbGzip: styles.transferBytes / 1024,
		})
	})
}

/** The entry's own scripts: what index.html loads and preloads before any route code. */
const entrySize = (dist: string): Record<string, number> => {
	const html = readFileSync(path.join(dist, "index.html"), "utf8")
	const refs = [
		...html.matchAll(/<(?:script[^>]+src|link[^>]+rel="modulepreload"[^>]+href)="([^"]+\.js)"/g),
	].map((match) => match[1] ?? "")
	const files = [...new Set(refs)]
		.map((ref) => path.join(dist, ref.replace(/^\//, "")))
		.filter((file) => existsSync(file))
	const raw = files.map((file) => readFileSync(file))
	return {
		entryScripts: files.length,
		entryKbGzip: raw.reduce((sum, bytes) => sum + gzipSync(bytes, { level: 9 }).length, 0) / 1024,
		entryKbRaw: raw.reduce((sum, bytes) => sum + bytes.length, 0) / 1024,
	}
}

export const load: Scenario = {
	name: "load",
	description: "Cold first load of app and landing entry routes: JS bytes, FCP, LCP, content, TTI.",
	parity: "Both apps are production builds made with one env (scripts/bench/prepare.ts) and served by one static server with the same gzip; both landings are `astro build` of their ref; the app's API answers are the same stub.",
	run: async (context) => {
		registerDashboard("dash_load", boardDocument({ id: "dash_load", tiles: 12, tableRows: 25 }))
		if (context.run === 1 && context.throttle === 1)
			context.record(
				"web entry (static, from dist)",
				entrySize(path.join(context.checkout, "apps/web/dist")),
			)
		for (const route of ROUTES) await runRoute(context, route)
	},
}
