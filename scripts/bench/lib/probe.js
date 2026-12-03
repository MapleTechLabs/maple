// Injected before any page script (addInitScript). Records long tasks, paints, frames and DOM
// mutations into `window.__bench`, which the harness reads around each measured step. Plain JS: it
// runs in the page as is, the same file for both builds.
;(() => {
	const state = {
		longTasks: [],
		frames: [],
		recordingFrames: false,
		lastMutationAt: 0,
		mutations: 0,
		fcp: 0,
		lcp: 0,
	}
	window.__bench = state

	const observe = (type, onEntry) => {
		try {
			new PerformanceObserver((list) => list.getEntries().forEach(onEntry)).observe({
				type,
				buffered: true,
			})
		} catch {}
	}
	observe("longtask", (entry) => state.longTasks.push({ start: entry.startTime, duration: entry.duration }))
	observe("paint", (entry) => {
		if (entry.name === "first-contentful-paint") state.fcp = entry.startTime
	})
	observe("largest-contentful-paint", (entry) => {
		state.lcp = entry.startTime
	})

	// The input time of the last trusted click as epoch ms, kept in sessionStorage so it survives a
	// click that loads a new document.
	addEventListener(
		"click",
		(event) => {
			try {
				sessionStorage.setItem(
					"__bench.lastClickAt",
					String(performance.timeOrigin + event.timeStamp),
				)
			} catch {}
		},
		{ capture: true },
	)
	state.lastClickAt = () => Number(sessionStorage.getItem("__bench.lastClickAt") ?? "0")

	const onFrame = (time) => {
		if (state.recordingFrames) state.frames.push(time)
		requestAnimationFrame(onFrame)
	}
	requestAnimationFrame(onFrame)

	const startObserver = () =>
		new MutationObserver((records) => {
			state.mutations += records.length
			state.lastMutationAt = performance.now()
		}).observe(document.documentElement, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
		})
	if (document.documentElement !== null) startObserver()
	else document.addEventListener("DOMContentLoaded", startObserver)

	/** Long tasks that started in [from, to] and their blocking time (the part over 50 ms). */
	state.longTasksBetween = (from, to) => {
		const tasks = state.longTasks.filter((task) => task.start >= from && task.start <= to)
		return {
			count: tasks.length,
			totalBlockingMs: tasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0),
			longestMs: tasks.reduce((max, task) => Math.max(max, task.duration), 0),
			busyMs: tasks.reduce((sum, task) => sum + task.duration, 0),
		}
	}

	/** End of the last long task, or 0. */
	state.lastLongTaskEnd = () =>
		state.longTasks.reduce((end, task) => Math.max(end, task.start + task.duration), 0)

	state.startFrames = () => {
		state.frames = []
		state.recordingFrames = true
	}

	/** Frame intervals since `startFrames`; dropped = frames missed against 60 Hz. */
	state.stopFrames = () => {
		state.recordingFrames = false
		const times = state.frames
		const intervals = []
		for (let i = 1; i < times.length; i++) intervals.push(times[i] - times[i - 1])
		const sorted = [...intervals].sort((a, b) => a - b)
		const p95 =
			sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
		const dropped = intervals.reduce(
			(sum, gap) => sum + Math.max(0, Math.round(gap / (1000 / 60)) - 1),
			0,
		)
		const span = times.length < 2 ? 0 : times[times.length - 1] - times[0]
		return {
			frames: times.length,
			droppedFrames: dropped,
			p95FrameMs: p95,
			maxFrameMs: sorted.length === 0 ? 0 : sorted[sorted.length - 1],
			fps: span === 0 ? 0 : ((times.length - 1) * 1000) / span,
		}
	}

	/**
	 * Resolves once the DOM has not changed for `quietMs` (or `timeoutMs` passed) and two more
	 * frames painted. `settledAt` is the last mutation (the content's final commit), `paintedAt`
	 * when the frames after it were drawn.
	 */
	state.settle = (quietMs, timeoutMs) =>
		new Promise((resolve) => {
			const started = performance.now()
			const tick = () => {
				const now = performance.now()
				const quiet = now - state.lastMutationAt >= quietMs
				if (quiet || now - started > timeoutMs)
					return requestAnimationFrame(() =>
						requestAnimationFrame(() =>
							resolve({
								settled: quiet,
								settledAt: Math.max(state.lastMutationAt, started),
								paintedAt: performance.now(),
							}),
						),
					)
				setTimeout(tick, 10)
			}
			tick()
		})

	/** The next frame after the current one was presented: "painted" for a step. */
	state.nextPaint = () =>
		new Promise((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(performance.now()), 0)))

	state.heap = () => {
		const memory = performance.memory
		return memory ? memory.usedJSHeapSize : 0
	}
})()
