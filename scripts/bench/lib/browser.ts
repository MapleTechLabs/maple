/**
 * Headless Chromium through playwright-core, found where bun installs it, with a cold context per
 * run, CPU throttling over CDP and the API stub installed before the first request.
 */
import { readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
	chromium,
	type Browser,
	type BrowserContext,
	type CDPSession,
	type LaunchOptions,
	type Page,
} from "playwright-core"
import { installApiStub, type StubLog, type StubOptions } from "./stub"

const newestDir = (parent: string, prefix: string): string | undefined => {
	const names = readdirSync(parent).filter((name) => name.startsWith(prefix))
	names.sort()
	return names.length === 0 ? undefined : path.join(parent, names[names.length - 1] ?? "")
}

/** The newest installed headless shell; PLAYWRIGHT_CHROMIUM_PATH overrides. */
const chromiumPath = (): string | undefined => {
	if (process.env.PLAYWRIGHT_CHROMIUM_PATH) return process.env.PLAYWRIGHT_CHROMIUM_PATH
	const cache = path.join(os.homedir(), "Library/Caches/ms-playwright")
	const linuxCache = path.join(os.homedir(), ".cache/ms-playwright")
	const base = process.platform === "darwin" ? cache : linuxCache
	const dir = newestDir(base, "chromium_headless_shell-")
	if (dir === undefined) return undefined
	const arch = process.arch === "arm64" ? "mac-arm64" : "mac-x64"
	return process.platform === "darwin"
		? path.join(dir, `chrome-headless-shell-${arch}/chrome-headless-shell`)
		: path.join(dir, "chrome-headless-shell-linux64/chrome-headless-shell")
}

export const launchBrowser = async (): Promise<Browser> => {
	const options: LaunchOptions = {
		headless: true,
		// Timers and rAF at full speed even though nothing is on screen.
		args: [
			"--disable-renderer-backgrounding",
			"--disable-background-timer-throttling",
			"--disable-backgrounding-occluded-windows",
			"--enable-precise-memory-info",
			"--js-flags=--expose-gc",
		],
	}
	const executablePath = chromiumPath()
	if (executablePath !== undefined) options.executablePath = executablePath
	return chromium.launch(options)
}

export interface BenchPage {
	readonly context: BrowserContext
	readonly page: Page
	readonly cdp: CDPSession
	readonly log: StubLog
	readonly close: () => Promise<void>
}

export const VIEWPORT = { width: 1440, height: 900 }

/** A fresh context (empty cache, storage, service workers), throttled, stubbed, signed in. */
export const openPage = async (
	browser: Browser,
	options: { readonly throttle: number; readonly stub: StubOptions },
): Promise<BenchPage> => {
	const context = await browser.newContext({
		viewport: VIEWPORT,
		deviceScaleFactor: 1,
		serviceWorkers: "block",
	})
	// The self-hosted session the app reads at boot; the stub accepts any bearer.
	await context.addInitScript(() => {
		sessionStorage.setItem("maple.self_hosted.token", "bench-token")
	})
	await context.addInitScript({ path: path.join(import.meta.dirname, "probe.js") })
	const log = await installApiStub(context, options.stub)
	const page = await context.newPage()
	const cdp = await context.newCDPSession(page)
	await cdp.send("Performance.enable")
	if (options.throttle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: options.throttle })
	return { context, page, cdp, log, close: () => context.close() }
}

/** Script, layout and recalc-style seconds the renderer spent so far (CDP Performance metrics). */
export const cdpMetrics = async (cdp: CDPSession): Promise<Record<string, number>> => {
	const { metrics } = await cdp.send("Performance.getMetrics")
	return Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]))
}

/** Main-thread busy time between two CDP metric snapshots, in ms. */
export const cpuDelta = (before: Record<string, number>, after: Record<string, number>) => ({
	scriptMs: ((after.ScriptDuration ?? 0) - (before.ScriptDuration ?? 0)) * 1000,
	layoutMs: ((after.LayoutDuration ?? 0) - (before.LayoutDuration ?? 0)) * 1000,
	styleMs: ((after.RecalcStyleDuration ?? 0) - (before.RecalcStyleDuration ?? 0)) * 1000,
	taskMs: ((after.TaskDuration ?? 0) - (before.TaskDuration ?? 0)) * 1000,
})
