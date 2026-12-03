/**
 * Steps every scenario is built from: wait for a page's content, settle, and read what the main
 * thread did (long tasks, blocking time, CDP script/layout/style time, frames, heap) over a step.
 * All times are page time (`performance.now()`), so the CDP round trip of the harness never counts.
 */
import type { Page } from "playwright-core"
import { cdpMetrics, cpuDelta, type BenchPage } from "./browser"

/** A page's content: a selector that must match at least `min` elements. */
export interface ContentCheck {
	readonly selector: string
	readonly min: number
	/** Text the page heading must have, so the old page's rows never count for the new one. */
	readonly heading?: string
	/** The pathname the page must be on. */
	readonly path?: string
}

export type Metrics = Record<string, number>

const QUIET_MS = 300
const STEP_TIMEOUT_MS = 30_000

const isNavigationRace = (error: unknown): boolean =>
	error instanceof Error && /Execution context was destroyed|navigation|Target closed/.test(error.message)

/**
 * Resolves with the page time at which `check` first held. Survives the document being replaced
 * while it waits (a click that turned into a full load), then waits in the new document.
 */
export const waitForContent = async (
	page: Page,
	check: ContentCheck,
	timeoutMs = STEP_TIMEOUT_MS,
): Promise<number> => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const result = await page
			.waitForFunction(
				({ selector, min, heading, path }) => {
					if (path !== undefined && location.pathname !== path) return false
					if (heading !== undefined) {
						const titles = Array.from(
							document.querySelectorAll("h1, h2, [data-slot='page-title']"),
						)
						if (!titles.some((title) => title.textContent?.trim() === heading)) return false
					}
					return document.querySelectorAll(selector).length >= min ? performance.now() : false
				},
				check,
				{ timeout: Math.max(1, deadline - Date.now()), polling: "raf" },
			)
			.then((handle) => handle.jsonValue())
			.catch((error: unknown) => {
				if (isNavigationRace(error) && Date.now() < deadline) return undefined
				throw error
			})
		if (result !== undefined) return Number(result)
		await page.waitForLoadState("domcontentloaded").catch(() => undefined)
	}
}

/** The page's clock origin (epoch ms), to compare times across a document load. */
export const timeOrigin = (page: Page): Promise<number> => page.evaluate(() => performance.timeOrigin)

export const settle = (page: Page): Promise<{ settled: boolean; settledAt: number; paintedAt: number }> =>
	page.evaluate(([quiet, timeout]) => window.__bench.settle(quiet, timeout), [
		QUIET_MS,
		STEP_TIMEOUT_MS,
	] as const)

export const now = (page: Page): Promise<number> => page.evaluate(() => performance.now())

/** Main-thread cost between `from` (page time) and now: long tasks plus CDP busy time since `cdpBefore`. */
export const mainThreadSince = async (
	bench: BenchPage,
	from: number,
	to: number,
	cdpBefore: Record<string, number>,
): Promise<Metrics> => {
	const tasks = await bench.page.evaluate(([start, end]) => window.__bench.longTasksBetween(start, end), [
		from,
		to,
	] as const)
	const cpu = cpuDelta(cdpBefore, await cdpMetrics(bench.cdp))
	return {
		longTasks: tasks.count,
		totalBlockingMs: tasks.totalBlockingMs,
		longestTaskMs: tasks.longestMs,
		scriptMs: cpu.scriptMs,
		layoutMs: cpu.layoutMs,
		styleMs: cpu.styleMs,
		taskMs: cpu.taskMs,
	}
}

/** JS heap after a full GC (`--expose-gc`), in MB. */
export const heapMb = async (page: Page): Promise<number> => {
	await page.evaluate(() => window.gc?.())
	return (await page.evaluate(() => window.__bench.heap())) / (1024 * 1024)
}

/**
 * Runs `act` (which starts the step and returns its start as epoch ms: `timeOrigin + now` in the
 * page), waits for `check` and for the DOM to settle, and reports the step: time to content, time to
 * settled, and the main thread over it. Times are compared in epoch ms, so a step that replaced the
 * document (a link that did a full load) is still timed end to end; it is flagged `fullLoad: 1`, and
 * its main-thread numbers then cover the new document only.
 */
export const timedStep = async (
	bench: BenchPage,
	check: ContentCheck,
	act: () => Promise<number>,
): Promise<Metrics> => {
	const cdpBefore = await cdpMetrics(bench.cdp)
	// A first `goto` from about:blank is a load by definition, not a routing step that reloaded.
	const originBefore = bench.page.url() === "about:blank" ? 0 : await timeOrigin(bench.page).catch(() => 0)
	const startEpoch = await act()
	const seenAt = await waitForContent(bench.page, check)
	const { settledAt, paintedAt } = await settle(bench.page)
	const origin = await timeOrigin(bench.page)
	const fullLoad = originBefore !== 0 && origin !== originBefore
	const startInPage = Math.max(0, startEpoch - origin)
	const main = await mainThreadSince(bench, startInPage, paintedAt, fullLoad ? {} : cdpBefore)
	return {
		contentMs: origin + seenAt - startEpoch,
		settledMs: origin + Math.max(settledAt, seenAt) - startEpoch,
		fullLoad: fullLoad ? 1 : 0,
		...main,
	}
}

/** Wheel-scrolls the element under `point` in `steps` steps, recording frames and long tasks. */
export const scrollFrames = async (
	bench: BenchPage,
	point: { readonly x: number; readonly y: number },
	steps: number,
	deltaY: number,
): Promise<Metrics> => {
	const { page } = bench
	await page.mouse.move(point.x, point.y)
	const cdpBefore = await cdpMetrics(bench.cdp)
	const start = await page.evaluate(() => {
		window.__bench.startFrames()
		return performance.now()
	})
	for (let i = 0; i < steps; i++) {
		await page.mouse.wheel(0, deltaY)
		await page.evaluate(() => window.__bench.nextPaint())
	}
	const { paintedAt } = await settle(page)
	const frames = await page.evaluate(() => window.__bench.stopFrames())
	const main = await mainThreadSince(bench, start, paintedAt, cdpBefore)
	return {
		scrollMs: paintedAt - start,
		droppedFrames: frames.droppedFrames,
		p95FrameMs: frames.p95FrameMs,
		maxFrameMs: frames.maxFrameMs,
		fps: frames.fps,
		...main,
	}
}

/** Pointer drag from `from` to `to` in `steps` moves, recording frames and long tasks. */
export const dragFrames = async (
	bench: BenchPage,
	from: { readonly x: number; readonly y: number },
	to: { readonly x: number; readonly y: number },
	steps: number,
): Promise<Metrics> => {
	const { page } = bench
	await page.mouse.move(from.x, from.y)
	const cdpBefore = await cdpMetrics(bench.cdp)
	const start = await page.evaluate(() => {
		window.__bench.startFrames()
		return performance.now()
	})
	await page.mouse.down()
	for (let i = 1; i <= steps; i++) {
		await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps)
		await page.evaluate(() => window.__bench.nextPaint())
	}
	await page.mouse.up()
	const { paintedAt } = await settle(page)
	const frames = await page.evaluate(() => window.__bench.stopFrames())
	const main = await mainThreadSince(bench, start, paintedAt, cdpBefore)
	return {
		gestureMs: paintedAt - start,
		droppedFrames: frames.droppedFrames,
		p95FrameMs: frames.p95FrameMs,
		maxFrameMs: frames.maxFrameMs,
		...main,
	}
}

declare global {
	interface Window {
		/** V8's collector, exposed by `--js-flags=--expose-gc`. */
		gc?: () => void
		__bench: {
			longTasksBetween: (
				from: number,
				to: number,
			) => { count: number; totalBlockingMs: number; longestMs: number; busyMs: number }
			lastLongTaskEnd: () => number
			startFrames: () => void
			stopFrames: () => {
				frames: number
				droppedFrames: number
				p95FrameMs: number
				maxFrameMs: number
				fps: number
			}
			settle: (
				quietMs: number,
				timeoutMs: number,
			) => Promise<{ settled: boolean; settledAt: number; paintedAt: number }>
			nextPaint: () => Promise<number>
			heap: () => number
			lastClickAt: () => number
			fcp: number
			lcp: number
			longTasks: Array<{ start: number; duration: number }>
		}
	}
}
