import type { Browser } from "playwright-core"
import { openPage, type BenchPage } from "./browser"
import type { BoardDocument } from "./boards"
import { dashboardDocuments, type FixtureProfile } from "./fixtures"
import { defaultStub } from "./stub"
import type { Metrics } from "./measure"

export type Side = "before" | "after"

export interface ScenarioContext {
	readonly browser: Browser
	readonly side: Side
	/** The web build's static server. */
	readonly webUrl: string
	/** The landing build's static server, when it was built. */
	readonly landingUrl: string | undefined
	/** Absolute path of this side's checkout. */
	readonly checkout: string
	readonly throttle: number
	readonly run: number
	/** Records one case's metrics for this run. */
	readonly record: (caseName: string, metrics: Metrics) => void
	/** A fresh, cold, throttled, stubbed page. */
	readonly open: (profile?: Partial<FixtureProfile>) => Promise<BenchPage>
	readonly verbose: boolean
}

export interface Scenario {
	readonly name: string
	readonly description: string
	/** How both builds get the same input. */
	readonly parity: string
	readonly run: (context: ScenarioContext) => Promise<void>
}

export const makeOpen =
	(browser: Browser, throttle: number) =>
	(profile: Partial<FixtureProfile> = {}): Promise<BenchPage> =>
		openPage(browser, { throttle, stub: defaultStub(profile) })

const CASE_TIMEOUT_MS = 8 * 60_000

/** Runs `body` with a page and always closes it; a failed case is reported and skipped. */
export const withPage = async (
	context: ScenarioContext,
	caseName: string,
	profile: Partial<FixtureProfile>,
	body: (bench: BenchPage) => Promise<void>,
): Promise<void> => {
	const bench = await context.open(profile)
	const errors: Array<string> = []
	bench.page.on("pageerror", (error) => errors.push(error.message))
	// A case that hangs (a gesture that never ends, a page that never settles) fails, not the run.
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`case timed out after ${CASE_TIMEOUT_MS / 1000}s`)),
			CASE_TIMEOUT_MS,
		)
	})
	await Promise.race([body(bench), timeout]).catch((error: unknown) => {
		console.error(
			`  ! ${context.side} ${caseName}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
		)
		if (errors.length > 0) console.error(`    page errors: ${errors.slice(0, 3).join(" | ")}`)
		context.record(`${caseName} (failed)`, { failed: 1 })
	})
	clearTimeout(timer)
	await bench.close()
	if (context.verbose && bench.log.unknown().length > 0) {
		const paths = [...new Set(bench.log.unknown().map((entry) => `${entry.method} ${entry.path}`))]
		console.log(`    ${context.side} ${caseName}: unanswered ${paths.join(", ")}`)
	}
}

export const registerDashboard = (id: string, document: BoardDocument): void => {
	dashboardDocuments.set(id, document)
}

/**
 * Clicks an in-app link to `href` with a real (trusted) pointer click and returns the click's time
 * as epoch ms. The link is one of our own, pinned over the page, so both builds route the same element
 * whatever their sidebar shows; both apps route a click on any same-origin `<a href>`.
 */
export const clickLink = async (bench: BenchPage, href: string): Promise<number> => {
	await bench.page.evaluate((target) => {
		document.getElementById("__bench-link")?.remove()
		const anchor = document.createElement("a")
		anchor.id = "__bench-link"
		anchor.href = target
		anchor.textContent = "bench"
		anchor.setAttribute(
			"style",
			"position:fixed;right:0;bottom:0;width:12px;height:12px;opacity:0.01;z-index:2147483647",
		)
		document.body.appendChild(anchor)
	}, href)
	await bench.page.click("#__bench-link")
	// Read after the click; the page may be a new document by now, the stored time survives it.
	for (let attempt = 0; ; attempt++) {
		const at = await bench.page.evaluate(() => window.__bench.lastClickAt()).catch(() => 0)
		if (at > 0 || attempt > 50) return at
		await bench.page.waitForTimeout(20)
	}
}

/** Clicks the first button whose text is `label`; returns the click as epoch ms. */
export const clickButton = (bench: BenchPage, label: string): Promise<number> =>
	bench.page.evaluate((text) => {
		const button = Array.from(document.querySelectorAll("button")).find(
			(element) => element.textContent?.trim() === text,
		)
		if (button === undefined) throw new Error(`no button "${text}"`)
		const start = performance.timeOrigin + performance.now()
		button.click()
		return start
	}, label)
