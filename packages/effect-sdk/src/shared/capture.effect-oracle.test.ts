import { Gen, Oracle } from "@maple/oracle"
import { Arbitrary, Array as Arr, Effect, Exit, Function, type Tracer } from "effect"
import { makeSpanBuffer } from "./flushable-tracer.js"

const actions = ["start", "end", "disable", "enable", "drain", "fail", "seal"] as const
type History = ReadonlyArray<(typeof actions)[number]>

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

const capture = (history: History) => {
	const buffer = makeSpanBuffer()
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

Oracle.test(
	Oracle.law({
		id: "effect-span-capture",
		statement:
			"For every capture history, each drain includes only spans started and ended during uninterrupted capture, restoring failed batches in order until a purge and never reopening after seal.",
		authority:
			"PrivacyOptions.requireConsent, SpanBuffer.restore and seal, Effect SDK README on failed flushes",
		limits: "Successful spans, LIFO ends, only the most recent drain may fail, below capacity.",
		histories: {
			arbitrary: Arbitrary.array(Gen.pick(actions), { maxLength: 40 }),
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
		calibrations: [
			{ name: "release denied span", history: "late grant", corrupt: () => [["1", "4"]] },
			{ name: "reverse retry", history: "final retry", corrupt: () => [["0"], ["3", "0"]] },
		],
	}),
)
