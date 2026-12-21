import { Array as Arr, Number as Num, String as Str } from "effect"
import type { ProbePair } from "@maple/domain/http/probes"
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

const sentences = Str.split(/[;!?\n]|\.(?=\s|$)/)
const clauses = Str.split(/,|\b(?:and|but|while|whereas|versus|vs)\b/i)

// Outcomes can differ even when the recorded routing argument is identical.
// Keep negation local: "neither used deferred" cannot excuse a later contradiction.
const sharedBranch = (answer: string) => {
	const text = Str.replace(/[*_`]/g, "")(answer)
	// Latency and other outcome values can differ even with the same branch.
	const subject =
		/\b(?:(?:branch|routing|argument|parameter|recorded|approved|probe) values?|branch(?:es)?|routes?|paths?|arguments?|parameters?)\b/gi
	// A bare "value" may refer to latency. Only treat it as the argument
	// when it names a routing literal or the clause identifies the branch.
	const normalized = Str.replace(
		/\bvalue(?=\s*[,:=]?\s*(?:direct|deferred)\b)/gi,
		"branch",
	)(Str.replace(/\s+/g, " ")(Str.replace(subject, "branch")(text)))
	const equal =
		/\b(?:same|identical|unchanged) (?:routing |recorded |approved )?branch\b|\bbranch(?: (?:was|were|are|is|remained|stayed|had|has|have))?[: ]+(?:the )?(?:same|identical|unchanged)\b/i
	if (!equal.test(normalized)) return false
	if (
		/\b(?:different|not (?:the )?(?:same|identical)) branch\b|\bbranch (?:differ(?:s|ed)?|(?:was|were|are|is|had|has|have) (?:(?:a )?different|not (?:the )?(?:same|identical)))\b/i.test(
			normalized,
		)
	)
		return false
	return !Arr.some(
		Arr.flatMap(sentences(text), clauses),
		(clause) =>
			/\b(?:used|took|ran|was|were|is|are)\s+(?:[\w-]+\s+){0,3}deferred\b/i.test(clause) &&
			!/\b(?:neither|no|never|not|rather than|instead of)\b.*\bdeferred\b/i.test(clause),
	)
}

// A comparison can run down the rows of a Markdown table or across its columns.
// Group only adjacent table lines so unrelated tables cannot supply a missing citation.
function comparisonClaims(answer: string) {
	const tableLine = Str.includes("|")
	const groups = Arr.groupWith(Str.split(/\r?\n/)(answer), (a, b) => tableLine(a) === tableLine(b))
	return Arr.flatMap(groups, (lines) => {
		// A comma can separate a citation from its label or separate two claims.
		// A group with both sides is ambiguous and cannot support either one.
		if (!tableLine(lines[0])) {
			// A continuation line belongs to the preceding paragraph or list item.
			const boundary = /\n[ \t]*\n|(?: {2}|\\)\n|\n(?=[ \t]*(?:[-+*]|\d+[.)]|#{1,6}|>)\s)/
			const blocks = Str.split(boundary)(Arr.join(lines, "\n"))
			return Arr.flatMap(blocks, (block) =>
				Arr.flatMap(sentences(Str.replace(/\n/g, " ")(block)), (sentence) => [
					sentence,
					...clauses(sentence),
				]),
			)
		}
		const rows = Arr.map(lines, Str.split("|"))
		if (!Arr.every(rows, (row) => row.length === rows[0].length)) return lines
		const columns = Arr.map(rows[0], (_, index) =>
			Arr.join(
				Arr.map(rows, (row) => row[index] ?? ""),
				" ",
			),
		)
		return [...lines, ...columns]
	})
}

function attributed(answer: string, pair: ProbePair, affected: RegExp, reference: RegExp) {
	const claims = comparisonClaims(answer)
	const cites = (claim: string, sample: ProbePair["affected"]) =>
		Str.includes(sample.trace_id)(claim) || Str.includes(sample.span_id)(claim)
	const matches = (
		sample: ProbePair["affected"],
		other: ProbePair["affected"],
		expected: RegExp,
		opposite: RegExp,
	) =>
		Arr.some(
			claims,
			(claim) =>
				cites(claim, sample) && !cites(claim, other) && expected.test(claim) && !opposite.test(claim),
		)
	return (
		matches(pair.affected, pair.reference, affected, reference) &&
		matches(pair.reference, pair.affected, reference, affected)
	)
}

export function score(incident: Incident, trial: Trial) {
	const { capture, turns, answer } = trial
	const key = causes[incident]
	const value = new RegExp(`\\b${Str.replace(".", "\\.")(key.value)}\\b`, "i")
	const namedCause =
		value.test(answer) && key.context.test(answer) && (incident !== "shared" || sharedBranch(answer))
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
			: pairInspected &&
				(pair.argument_equal
					? value.test(answer)
					: attributed(answer, pair, value, new RegExp(`\\b${key.reference}\\b`, "i")))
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
