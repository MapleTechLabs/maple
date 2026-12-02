import { Array as Arr } from "effect"

/**
 * `window.__dashboardGridBench` on `/lab/bench/dashboard-grid`. `commits` counts DOM commits under
 * the board (mutation batches that are more than the lifted tile following the pointer);
 * `contentRenders` counts the batches that reached a tile's content, which a drag should never do.
 * Layout writes are counted by the lab's `UpdateBoardLayouts` and read through `layoutWrites`; `mount`
 * times the board's first mount.
 */
interface InteractionMetrics {
	frames: number
	frameP95Ms: number
	droppedFrames: number
	longTasks: number
	totalBlockingMs: number
	commits: number
	contentRenders: number
}

interface MountMetrics {
	mountMs: number
	layoutShift: number
	commits: number
}

export type LayoutWrites = Readonly<{ count: number; lastSize: number }>

export interface DashboardGridBenchHarness {
	ready: boolean
	widgets: number
	beginInteraction: () => void
	endInteraction: () => Promise<InteractionMetrics>
	/** The first mount's timing; resolves once every tile is on the page. */
	mount: () => Promise<MountMetrics>
	layoutWrites: () => LayoutWrites
}

declare global {
	interface Window {
		__dashboardGridBench?: DashboardGridBenchHarness
	}
}

const FRAME_MS = 1000 / 60

const percentile = (values: ReadonlyArray<number>, p: number): number => {
	if (values.length === 0) return 0
	const sorted = Arr.sort(values, (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0))
	return sorted[Math.min(sorted.length - 1, Math.round((p / 100) * (sorted.length - 1)))] ?? 0
}

const nextPaint = () =>
	new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

/** The lifted tile and the resize ghost follow the pointer through style patches; those do not count. */
const isPointerFollow = (record: MutationRecord): boolean =>
	record.type === "attributes" &&
	record.attributeName === "style" &&
	record.target instanceof Element &&
	(record.target.hasAttribute("data-grid-item") ||
		record.target.matches('[aria-hidden="true"].border-dashed'))

/** A mutation inside a tile's content (its card panel), not its frame or placement. */
const isContent = (record: MutationRecord): boolean => {
	const target = record.target instanceof Element ? record.target : record.target.parentElement
	return target?.closest('[data-grid-item] [data-slot="card-panel"]') != null
}

type Counts = { commits: number; contentRenders: number }

/** Counts DOM commits (mutation batches) under `root` until the returned stop is called. */
const watchCommits = (root: Element) => {
	const counts: Counts = { commits: 0, contentRenders: 0 }
	const observer = new MutationObserver((records) => {
		if (!Arr.every(records, isPointerFollow)) counts.commits++
		if (Arr.some(records, isContent)) counts.contentRenders++
	})
	observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
	return (): Counts => {
		observer.disconnect()
		return counts
	}
}

/**
 * The first mount, from the lab's start to every grip on the page, its layout shift and its DOM
 * commits (until 400 ms after the grips appear).
 */
const watchMount = (root: Element, startedAt: number, isReady: () => boolean): Promise<MountMetrics> => {
	const shift = { value: 0 }
	const observer = new PerformanceObserver((list) =>
		Arr.forEach(list.getEntries(), (entry) => {
			if ("value" in entry && typeof entry.value === "number") shift.value += entry.value
		}),
	)
	observer.observe({ type: "layout-shift", buffered: true })
	const stopCommits = watchCommits(root)
	return new Promise<MountMetrics>((resolve) => {
		const poll = () => {
			if (!isReady()) return void requestAnimationFrame(poll)
			const mountMs = performance.now() - startedAt
			setTimeout(() => {
				observer.disconnect()
				resolve({ mountMs, layoutShift: shift.value, commits: stopCommits().commits })
			}, 400)
		}
		requestAnimationFrame(poll)
	})
}

type Interaction = { frames: Array<number>; longTasks: Array<PerformanceEntry>; stop: () => Counts }

/** Frame and long-task sampling plus DOM commits from `beginInteraction` to `endInteraction`. */
const startInteraction = (root: Element): Interaction => {
	const frames: Array<number> = []
	const longTasks: Array<PerformanceEntry> = []
	const sampling = { previous: performance.now(), handle: 0, running: true }
	const observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries()))
	observer.observe({ entryTypes: ["longtask"] })
	const stopCommits = watchCommits(root)
	const sample = (now: number) => {
		frames.push(now - sampling.previous)
		sampling.previous = now
		if (sampling.running) sampling.handle = requestAnimationFrame(sample)
	}
	sampling.handle = requestAnimationFrame(sample)
	return {
		frames,
		longTasks,
		stop: () => {
			sampling.running = false
			cancelAnimationFrame(sampling.handle)
			observer.disconnect()
			return stopCommits()
		},
	}
}

const finish = (interaction: Interaction): InteractionMetrics => {
	const counts = interaction.stop()
	return {
		frames: interaction.frames.length,
		frameP95Ms: percentile(interaction.frames, 95),
		droppedFrames: Arr.filter(interaction.frames, (duration) => duration > FRAME_MS * 1.5).length,
		longTasks: interaction.longTasks.length,
		totalBlockingMs: Arr.reduce(
			interaction.longTasks,
			0,
			(sum, entry) => sum + Math.max(0, entry.duration - 50),
		),
		commits: counts.commits,
		contentRenders: counts.contentRenders,
	}
}

/** The open interaction, and the readiness poll's frame. */
interface HarnessState {
	interaction: Interaction | null
	handle: number
}

/** Installs the harness on `root`; `ready` flips once every tile's grip is on the page. */
export const installDashboardGridBench = (
	root: Element,
	count: number,
	options: Readonly<{ startedAt: number; layoutWrites: () => LayoutWrites }>,
): (() => void) => {
	const state: HarnessState = { interaction: null, handle: 0 }
	const isReady = () => root.querySelectorAll("[data-grid-item] .widget-drag-handle").length >= count
	const mounted = watchMount(root, options.startedAt, isReady)
	const harness: DashboardGridBenchHarness = {
		ready: false,
		widgets: count,
		beginInteraction: () => {
			state.interaction?.stop()
			state.interaction = startInteraction(root)
		},
		endInteraction: () =>
			nextPaint().then(() => {
				const interaction = state.interaction ?? startInteraction(root)
				state.interaction = null
				return finish(interaction)
			}),
		mount: () => mounted,
		layoutWrites: options.layoutWrites,
	}
	window.__dashboardGridBench = harness
	const poll = () => {
		harness.ready = isReady()
		if (!harness.ready) state.handle = requestAnimationFrame(poll)
	}
	state.handle = requestAnimationFrame(poll)
	return () => {
		cancelAnimationFrame(state.handle)
		state.interaction?.stop()
		if (window.__dashboardGridBench === harness) delete window.__dashboardGridBench
	}
}
