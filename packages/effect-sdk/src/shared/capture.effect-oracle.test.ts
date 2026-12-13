import { Gen, Oracle } from "@maple/oracle"
import { Arbitrary, Array as Arr, Effect, Exit, Function, type Tracer } from "effect"
import { makeSpanBuffer, type SpanBuffer } from "./flushable-tracer.js"

const actions = ["start", "end", "disable", "enable", "drain", "fail", "seal"] as const
type History = ReadonlyArray<(typeof actions)[number]>
// Spans and drains common, seal rare: a seal ends capture for the rest of the history.
const step = Gen.weighted(
	{ arbitrary: Gen.pick(["start", "end"] as const), weight: 10 },
	{ arbitrary: Gen.pick(["drain", "fail"] as const), weight: 6 },
	{ arbitrary: Gen.pick(["disable", "enable"] as const), weight: 6 },
	{ arbitrary: Gen.pick(["seal"] as const), weight: 1 },
)

// Keep the complete history of starts. A span belongs to a drain only if it began
// after the last purge while enabled, and finished before sealing. A failed drain
// puts eligible spans back in their original position, ahead of later completions.
function expected(history: History) {
	const drains: string[][] = []
	const open: number[] = []
	let pending: string[] = []
	let sent: string[] = []
	let enabled = true
	let sealed = false
	let firstEligible = 0
	for (const [index, action] of history.entries()) {
		switch (action) {
			case "disable":
				enabled = false
				pending = []
				sent = []
				break
			case "enable":
				if (!enabled) firstEligible = index
				enabled = true
				break
			case "seal":
				sealed = true
				break
			case "start":
				open.push(index)
				break
			case "end": {
				const start = open.pop()
				if (start !== undefined && start >= firstEligible && enabled && !sealed)
					pending.push(String(start))
				break
			}
			case "drain":
				sent = pending
				pending = []
				drains.push([...sent])
				break
			case "fail":
				pending = [...sent, ...pending]
				sent = []
				break
		}
	}
	return [...drains, pending]
}

/** The driver over a buffer as callers get it, or with a planted slip wrapped around it. */
const captureWith = (slip: (buffer: SpanBuffer) => SpanBuffer) => (history: History) => {
	const buffer = slip(makeSpanBuffer())
	return Effect.gen(function* () {
		const open: Tracer.Span[] = []
		const drains: string[][] = []
		let sent: ReturnType<typeof buffer.drain> = []
		let epoch = 0
		for (const [index, action] of history.entries()) {
			switch (action) {
				case "disable":
					buffer.setDisabled(true)
					break
				case "enable":
					buffer.setDisabled(false)
					break
				case "seal":
					buffer.seal()
					break
				case "start":
					open.push(yield* Effect.makeSpan(String(index)))
					break
				case "end":
					open.pop()?.end(BigInt(index), Exit.void)
					break
				case "drain":
					epoch = buffer.epoch()
					sent = buffer.drain()
					drains.push(Arr.map(sent, (span) => span.name))
					break
				case "fail":
					buffer.restore(sent, epoch)
					sent = []
					break
			}
		}
		return [...drains, Arr.map(buffer.drain(), (span) => span.name)]
	}).pipe(Effect.provide(buffer.tracerLayer))
}

const capture = captureWith(Function.identity)

// Planted wrong restores, each wrapped around the real buffer.
const behindLater = (b: SpanBuffer): SpanBuffer => ({
	...b,
	restore: (items, drainedAt) => {
		const now = b.epoch()
		const later = b.drain()
		b.restore(items, drainedAt)
		b.restore(later, now)
	},
})
const staleEpochKept = (b: SpanBuffer): SpanBuffer => ({
	...b,
	restore: (items) => b.restore(items, b.epoch()),
})

Oracle.test(
	Oracle.law({
		id: "effect-span-capture",
		statement:
			"For every capture history, each drain includes only spans started and ended during uninterrupted capture, restoring failed batches in order until a purge and never reopening after seal.",
		authority:
			"PrivacyOptions.requireConsent, SpanBuffer.restore and seal, Effect SDK README on failed flushes",
		limits: "Successful spans, LIFO ends, only the most recent drain may fail, below capacity.",
		histories: {
			// The checker sizes arrays to about 10 whatever maxLength says, so histories get a floor.
			arbitrary: Arbitrary.array(step, { minLength: 16, maxLength: 40 }),
			runs: 400,
			constructed: [
				{ name: "late grant", history: ["disable", "start", "enable", "end", "start", "end"] },
				{ name: "withdrawal", history: ["start", "disable", "enable", "end"] },
				{
					name: "failed old batch",
					history: ["start", "end", "drain", "disable", "enable", "start", "end", "fail"],
				},
				{
					name: "final retry",
					history: [
						"start",
						"end",
						"drain",
						"start",
						"end",
						"seal",
						"fail",
						"enable",
						"start",
						"end",
					],
				},
			],
		},
		resolve: Function.identity<History>,
		model: expected,
		run: capture,
		check: (_history, actual, model) => Oracle.differs("drains", actual, model),
		mutants: [
			{ name: "a failed batch restored behind later spans", run: captureWith(behindLater) },
			{ name: "a batch from before a purge restored", run: captureWith(staleEpochKept) },
		],
		calibrations: [
			{ name: "release denied span", history: "late grant", corrupt: () => [["1", "4"]] },
			{ name: "reverse retry", history: "final retry", corrupt: () => [["0"], ["3", "0"]] },
		],
	}),
)
