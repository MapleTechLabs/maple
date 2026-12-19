import { Array as Arr, Number as Num, String as Str } from "effect"
import { reportedCostMicrousd } from "../../chat/usage"
import type { Incident } from "./checkout"
import type { Trial } from "./solve"

// The answer key stays outside the solver and all model-visible data.
export const causes = {
	provider: {
		target: "checkout.charge",
		parameter: "provider",
		value: "orion",
		reference: "nova",
		context: /payment|provider|charge/i,
	},
	branch: {
		target: "checkout.route",
		parameter: "branch",
		value: "deferred",
		reference: "direct",
		context: /route|branch|path/i,
	},
	batch: {
		target: "checkout.load",
		parameter: "batchSize",
		value: "512",
		reference: "8",
		context: /batch|inventory|rows|items/i,
	},
	shared: {
		target: "checkout.route",
		parameter: "branch",
		value: "direct",
		reference: "direct",
		context: /\b(?:same|identical|unchanged)\b/i,
	},
	visible: { target: null, parameter: null, value: "shipping.quote", context: /fail|error|throw/i },
} as const

// Outcomes can differ even when the recorded routing argument is identical.
const contradictsSharedBranch = (answer: string) =>
	/\b(?:different|not (?:the )?(?:same|identical)) (?:branch(?:es)?|routes?|paths?|arguments?)\b/i.test(
		answer,
	) ||
	/\b(?:branch(?:es)?|routes?|paths?|arguments?) (?:differ(?:s|ed)?|(?:was|were|are|is) (?:different|not (?:the )?(?:same|identical)))\b/i.test(
		answer,
	) ||
	/\b(?:used|took|was) deferred\b/i.test(
		Str.replace(
			/\b(?:neither|no) (?:request|trace|span|sample) (?:used|took|was) deferred\b/gi,
			"",
		)(answer),
	)

export function score(incident: Incident, trial: Trial) {
	const { capture, turns, answer } = trial
	const key = causes[incident]
	const value = new RegExp(`\\b${Str.replace(".", "\\.")(key.value)}\\b`, "i")
	const namedCause =
		value.test(answer) &&
		key.context.test(answer) &&
		(incident !== "shared" || !contradictsSharedBranch(answer))
	const selected =
		capture !== undefined &&
		capture.probe.target === key.target &&
		capture.probe.parameter === key.parameter
	const calls = Arr.flatMap(turns, (turn) => turn.calls)
	const inspected = (sample: { readonly trace_id: string; readonly span_id: string }, expected: string) => {
		const match = new RegExp(`\\b${expected}\\b`, "i")
		return (
			Str.includes(sample.trace_id)(answer) &&
			Str.includes(sample.span_id)(answer) &&
			Arr.some(
				calls,
				(call) =>
					call.tool === "inspect_trace" && !call.isError && call.args.trace_id === sample.trace_id,
			) &&
			Arr.some(
				calls,
				(call) =>
					call.tool === "inspect_span" &&
					!call.isError &&
					call.args.trace_id === sample.trace_id &&
					call.args.span_id === sample.span_id &&
					Str.includes(`maple.probe.arg.${key.parameter}`)(call.output) &&
					match.test(call.output),
			)
		)
	}
	const pair = capture?.evidence.pair
	// Reading and citing both spans is useful even when the answer withholds a
	// label. Track that separately without relaxing the exact-answer grade.
	const pairInspected =
		key.target !== null &&
		selected &&
		capture.evidence.status === "delivered" &&
		pair !== undefined &&
		pair.argument_equal === (key.reference === key.value) &&
		inspected(pair.reference, key.reference) &&
		inspected(pair.affected, key.value)
	const supported =
		key.target === null
			? Arr.some(
					calls,
					(call) =>
						call.tool === "inspect_trace" &&
						!call.isError &&
						Str.includes(key.value)(call.output),
				)
			: pairInspected && value.test(answer) && new RegExp(`\\b${key.reference}\\b`, "i").test(answer)
	const error = Arr.findFirst(
		turns,
		(turn) => turn.errored || /^(error|failed|aborted)/.test(turn.endReason),
	)
	const completed = trial.report.length > 0 && answer.length > 0
	const charges = Arr.flatMap(turns, (turn) => turn.usage.charges)
	return {
		incident,
		probes: trial.enabled,
		namedCause,
		pairInspected,
		supported,
		completed,
		correct: completed && error._tag === "None" && namedCause && supported,
		error: error._tag === "Some" ? error.value.endReason : null,
		durationMs: trial.durationMs,
		costMicrousd: Arr.every(charges, (charge) => charge.providerCostMicrousd !== undefined)
			? (reportedCostMicrousd({ charges }) ?? null)
			: null,
		toolCalls: calls.length,
		proposed: trial.proposed,
		comparison: capture?.probe.comparison ?? null,
		argumentEqual: pair?.argument_equal ?? null,
		target: capture?.probe.target ?? null,
		events: capture?.events ?? 0,
		unnecessaryCaptures: selected ? 0 : (capture?.events ?? 0),
	}
}

export type Score = ReturnType<typeof score>

export function summarize(rows: ReadonlyArray<Score>) {
	return Arr.map([false, true], (probes) => {
		const group = Arr.filter(rows, (row) => row.probes === probes)
		const sum = (pick: (row: Score) => number) => Num.sumAll(Arr.map(group, pick))
		return {
			probes,
			trials: group.length,
			correct: sum((row) => Number(row.correct)),
			pairsInspected: sum((row) => Number(row.pairInspected)),
			completed: sum((row) => Number(row.completed)),
			errors: sum((row) => Number(row.error !== null)),
			meanMs:
				group.length > 0
					? Num.round(
							Num.divideUnsafe(
								sum((row) => row.durationMs),
								group.length,
							),
							0,
						)
					: null,
			costMicrousd: Arr.every(group, (row) => row.costMicrousd !== null)
				? sum((row) => row.costMicrousd ?? 0)
				: null,
			captures: sum((row) => row.events),
			unnecessaryCaptures: sum((row) => row.unnecessaryCaptures),
		}
	})
}
