import { checker, newProblems, pollFailureReason, type ProbeSource } from "./poll.ts"
import { controller, hooks, type Binding, type CaptureOptions, type SpanReader } from "./runtime.ts"
import { sensitiveParameter } from "./sensitive.ts"

export type { ProbeSource } from "./poll.ts"

const MAX_TARGETS = 128
const MAX_PARAMETERS = 32
const MAX_PAIRS = 256
const points = new Map<string, Binding>()
const refused = new Set<string>()
let pairs = 0

function register(target: string, values: ProbeValues) {
	if (refused.has(target)) return
	const parameters = Object.keys(values).filter(
		(name) => /^[A-Za-z_$][\w$]{0,127}$/.test(name) && !sensitiveParameter(name),
	)
	if (
		!/^[a-zA-Z0-9_][\w./:@-]{0,127}$/.test(target) ||
		parameters.length === 0 ||
		parameters.length > MAX_PARAMETERS ||
		points.size === MAX_TARGETS ||
		pairs + parameters.length > MAX_PAIRS
	) {
		// Bounded, so an ID built from request data cannot grow it. Never throw into the application.
		if (refused.size < MAX_TARGETS) refused.add(target)
		if (refused.size === 1)
			console.warn("Maple probes: a probe was refused. See the limits in the README.")
		return
	}
	pairs += parameters.length
	const binding = { parameters, slot: hooks.push(undefined) - 1 }
	points.set(target, binding)
	return binding
}

export type ProbeValues = Readonly<Record<string, unknown>>

/**
 * Offers these values for a short capture on the active span. Costs a lookup until someone starts one.
 * Use a fixed ID per place in the code, and pass only values that are safe to store in a trace.
 */
export function probe(target: string, values: ProbeValues): void {
	try {
		const binding = points.get(target) ?? register(target, values)
		const capture = binding && hooks[binding.slot]
		capture?.(values)?.()
	} catch {
		// A getter on the values can throw. A probe never may.
	}
}

export interface ProbesOptions extends Omit<ProbeSource, "apiUrl" | "apiKey"> {
	/** Regional Maple API origin. Defaults to https://api.maple.dev. */
	readonly apiUrl?: string
	/** A server-side Maple API key. Without one, probes stay off. */
	readonly apiKey: string | undefined
	/** How often to check for a probe. Defaults to 5 seconds in `start` and 30 in `refresh`. */
	readonly intervalMs?: number
	/** A last local check on each value, before it is recorded. */
	readonly allowValue?: CaptureOptions["allowValue"]
	/** Receives each new problem once. Defaults to a console warning. */
	readonly onProblem?: (problem: string) => void
	/** Finds the active span when it is not in the OpenTelemetry context. */
	readonly activeSpan?: SpanReader
}

/** Connects `probe` calls to Maple. Create one per process; this alone starts nothing. */
export function createProbes(options: ProbesOptions) {
	const { apiKey, apiUrl = "https://api.maple.dev", intervalMs, onProblem } = options
	const report = onProblem ?? ((problem) => console.warn("Maple probes:", problem))
	const warn = (problem: string) => {
		try {
			report(problem)
		} catch {
			// A failing logger must not become an unhandled rejection in the application.
		}
	}
	const source = apiKey?.trim() ? { reportTargets: true, ...options, apiUrl, apiKey } : undefined
	const probes = controller(
		points,
		{ has: () => true },
		{ allowValue: options.allowValue ?? (() => true) },
		options.activeSpan,
		true,
	)
	const isNew = newProblems()
	const closed = new AbortController()
	let check: ReturnType<typeof checker> | undefined
	let checkedAt = -Infinity
	let running = false

	async function refresh() {
		if (!source || closed.signal.aborted) return
		checkedAt = performance.now()
		try {
			check ??= checker(probes, source)
			const statuses = await check(closed.signal)
			// Closing aborts a request that is under way. That is no outage.
			if (closed.signal.aborted) return
			for (const status of statuses) if (isNew(status)) warn(status)
		} catch (error) {
			warn(pollFailureReason(error))
			close()
		}
	}

	function close() {
		closed.abort()
		probes.close()
	}

	return {
		/** For a process that keeps running: checks in the background until `close`. */
		start() {
			if (running) return
			running = true
			const next = async () => {
				await refresh()
				if (!source || closed.signal.aborted) return
				const timer = setTimeout(() => void next(), intervalMs ?? 5000)
				// Never the reason a process stays alive.
				if (typeof timer === "object") timer.unref()
			}
			void next()
		},
		/**
		 * For a runtime without background work, such as Workers: call it once per request and pass the
		 * promise to `waitUntil`. It resolves at once when the last check is recent.
		 */
		async refresh() {
			if (performance.now() - checkedAt >= (intervalMs ?? 30_000)) await refresh()
		},
		/** Stops checking and ends a running capture. */
		close,
	}
}
