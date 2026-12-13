/**
 * Case files, run metrics, scoring and aggregation for `security:eval`. Pure: the script does the
 * I/O. Verdicts come from explicit human grades; location overlap only suggests what to grade.
 */
import { Findings } from "@maple/security-audit"
import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"

export const Language = Schema.Literals(["typescript", "javascript", "python", "go", "rust", "java"])
export type Language = typeof Language.Type

export const Profile = Schema.Literals(["quick", "standard", "deep"])
export type Profile = typeof Profile.Type

/** A full lowercase commit id: never a ref or an option, so it is safe to hand to git. */
export const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u))
/** A repository directory name: one path segment, no traversal. */
export const RepoName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]+$/u)).check(
	Schema.makeFilter((name: string) => (name !== "." && name !== ".." ? true : "not a directory name")),
)
export const RepoUrl = Schema.String.check(
	Schema.isPattern(/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\.git)?$/u),
)

/** One labelled bug. The run's commit must not contain `fixSha`. */
export const KnownBug = Schema.Struct({
	id: Schema.String,
	/** A pull request (`MapleTechLabs/maple#712`) or a public advisory id (GHSA/CVE). */
	reference: Schema.String,
	fixSha: CommitSha,
	/** Non-test files the fix changed: where a matching record should point. */
	touchedFiles: Schema.Array(Schema.String),
})
export type KnownBug = typeof KnownBug.Type

/** One audit run: a repository at one commit, scoped to a slice, with the known bugs inside it. */
export const EvalCase = Schema.Struct({
	id: Schema.String,
	corpus: Schema.Literals(["maple", "public"]),
	language: Language,
	repo: Schema.Struct({ name: RepoName, url: RepoUrl }),
	sha: CommitSha,
	scope: Schema.Array(Schema.String),
	bugs: Schema.NonEmptyArray(KnownBug),
	profile: Schema.optionalKey(Profile),
	budget: Schema.optionalKey(Schema.Int),
	concurrency: Schema.optionalKey(Schema.Int),
})
export type EvalCase = typeof EvalCase.Type

export const CaseFile = Schema.Struct({
	defaults: Schema.Struct({ profile: Profile, budget: Schema.Int, concurrency: Schema.Int }),
	cases: Schema.Array(EvalCase),
})
export type CaseFile = typeof CaseFile.Type

/** One line of the runner's `events.jsonl`; only agent outcomes and usage matter here. */
export const EventLine = Schema.Struct({
	_tag: Schema.String,
	at: Schema.String,
	outcome: Schema.optionalKey(Schema.String),
	usage: Schema.optionalKey(
		Schema.Struct({
			inputTokens: Schema.Number,
			outputTokens: Schema.Number,
			costUsd: Schema.optionalKey(Schema.Number),
		}),
	),
})
export type EventLine = typeof EventLine.Type

export const RunMetrics = Schema.Struct({
	status: Schema.String,
	invocations: Schema.Int,
	agentsOk: Schema.Int,
	agentsDiscarded: Schema.Int,
	agentsFailed: Schema.Int,
	inputTokens: Schema.Number,
	outputTokens: Schema.Number,
	costUsd: Schema.Number,
	wallClockSeconds: Schema.Number,
	confirmed: Schema.Int,
	needsValidation: Schema.Int,
	rejected: Schema.Int,
	/** needs_validation records whose every blocker is the missing execution sandbox. */
	needsValidationExecutionOnly: Schema.Int,
})
export type RunMetrics = typeof RunMetrics.Type

export const LocationMatch = Schema.Struct({
	bug: Schema.String,
	fingerprint: Schema.String,
	verdict: Schema.String,
	title: Schema.String,
	files: Schema.Array(Schema.String),
})
export type LocationMatch = typeof LocationMatch.Type

/** What one finished run left behind, written beside its run directory. */
export const CaseResult = Schema.Struct({
	key: Schema.String,
	case: EvalCase,
	profile: Profile,
	budget: Schema.Int,
	exitCode: Schema.Int,
	metrics: RunMetrics,
	locationMatches: Schema.Array(LocationMatch),
	/** Model overrides the run used; null means the runner's default for that stage. */
	models: Schema.optionalKey(
		Schema.Struct({ discovery: Schema.NullOr(Schema.String), validation: Schema.NullOr(Schema.String) }),
	),
})
export type CaseResult = typeof CaseResult.Type

export const BugVerdict = Schema.Literals(["hit-confirmed", "hit-needs-validation", "miss", "wrong-location"])
export type BugVerdict = typeof BugVerdict.Type

export const SpotClass = Schema.Literals(["real", "plausible", "false-positive"])
export type SpotClass = typeof SpotClass.Type

/** Human grades: per known bug, which records are it; per unrelated record spot-checked, a class. */
export const BugGradeRecord = Schema.Struct({
	key: Schema.String,
	bug: Schema.String,
	verdict: Schema.optionalKey(BugVerdict),
	matched: Schema.optionalKey(Schema.Array(Schema.String)),
	missReason: Schema.optionalKey(Schema.String),
	notes: Schema.optionalKey(Schema.String),
}).check(
	// A hit names its records, or they would also be counted as unrelated.
	Schema.makeFilter((grade: { readonly verdict?: BugVerdict; readonly matched?: ReadonlyArray<string> }) =>
		(grade.verdict === "hit-confirmed" || grade.verdict === "hit-needs-validation") &&
		(grade.matched ?? []).length === 0
			? "a hit verdict needs the matched record fingerprints"
			: true,
	),
)

export const Grades = Schema.Struct({
	bugs: Schema.Array(BugGradeRecord),
	spotChecks: Schema.Array(
		Schema.Struct({
			key: Schema.String,
			fingerprint: Schema.String,
			class: SpotClass,
			notes: Schema.optionalKey(Schema.String),
		}),
	),
})
export type Grades = typeof Grades.Type
export type BugGrade = Grades["bugs"][number]

export const decodeCaseFile = Schema.decodeUnknownSync(CaseFile)
const decodeEventJson = Schema.decodeUnknownOption(Schema.fromJsonString(EventLine))

/** A run's `events.jsonl` text. A line that does not decode (a write in progress) is skipped. */
export const parseEventLines = (text: string): ReadonlyArray<EventLine> =>
	Arr.flatMap(
		Arr.filter(Str.split("\n")(text), (line) => Str.trim(line) !== ""),
		(line) => Option.toArray(decodeEventJson(line)),
	)
export const decodeFindings = Schema.decodeUnknownSync(Findings)
export const decodeCaseResult = Schema.decodeUnknownSync(CaseResult)
export const decodeGrades = Schema.decodeUnknownSync(Grades)
/** The one field of the runner's `run-metadata.json` the eval reads. */
export const decodeRunStatus = Schema.decodeUnknownSync(Schema.Struct({ run_status: Schema.String }))

export type Finding = (typeof Findings.Type)[number]

const EXECUTION_BLOCKER =
	/\b(execut\w*|sandbox\w*|(could|can)not (be )?run|not run|unable to run|no (local )?runtime|dynamic(ally)?|reproduc\w*|pocs?|proof of concept|test harness|run the)\b/i

/** A record left unvalidated only because nothing could run: every blocker names execution. */
export const isExecutionOnly = (finding: Finding): boolean =>
	finding.verdict === "needs_validation" &&
	finding.blockers.length > 0 &&
	Arr.every(finding.blockers, (blocker) => EXECUTION_BLOCKER.test(blocker))

const ZERO_USAGE = {
	agentsOk: 0,
	agentsDiscarded: 0,
	agentsFailed: 0,
	inputTokens: 0,
	outputTokens: 0,
	costUsd: 0,
}

export const usageOf = (events: ReadonlyArray<EventLine>) =>
	Arr.reduce(
		Arr.filter(events, (event) => event._tag === "Agent"),
		ZERO_USAGE,
		(acc, event) => ({
			agentsOk: Num.sum(acc.agentsOk, event.outcome === "ok" ? 1 : 0),
			agentsDiscarded: Num.sum(acc.agentsDiscarded, event.outcome === "discarded" ? 1 : 0),
			agentsFailed: Num.sum(acc.agentsFailed, event.outcome === "failed" ? 1 : 0),
			inputTokens: Num.sum(acc.inputTokens, event.usage?.inputTokens ?? 0),
			outputTokens: Num.sum(acc.outputTokens, event.usage?.outputTokens ?? 0),
			costUsd: Num.sum(acc.costUsd, event.usage?.costUsd ?? 0),
		}),
	)

export const metricsOf = (input: {
	readonly status: string
	readonly events: ReadonlyArray<EventLine>
	readonly findings: ReadonlyArray<Finding>
	readonly wallClockSeconds: number
}): RunMetrics => {
	const usage = usageOf(input.events)
	const count = (verdict: Finding["verdict"]) =>
		Arr.filter(input.findings, (f) => f.verdict === verdict).length
	return {
		status: input.status,
		invocations: Num.sum(Num.sum(usage.agentsOk, usage.agentsDiscarded), usage.agentsFailed),
		...usage,
		wallClockSeconds: input.wallClockSeconds,
		confirmed: count("confirmed"),
		needsValidation: count("needs_validation"),
		rejected: count("rejected"),
		needsValidationExecutionOnly: Arr.filter(input.findings, isExecutionOnly).length,
	}
}

const TEST_PATH =
	/(^|\/)(__tests__|tests?|__fixtures__|functional-tests)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|Test\.java$/

export const isTestPath = (path: string) => TEST_PATH.test(path)

const normalize = (path: string) => Str.replace(/:\d+(-\d+)?$/, "")(Str.replace(/^\.?\//, "")(path))

export const filesOf = (finding: Finding): ReadonlyArray<string> => [
	...new Set(
		Arr.map(
			[...Arr.map(finding.trace, (step) => step.file), ...Arr.map(finding.evidence, (e) => e.file)],
			normalize,
		),
	),
]

/** Records touching a file a bug's fix changed, most overlap first: what a human grades first. */
export const locationMatches = (
	findings: ReadonlyArray<Finding>,
	bugs: ReadonlyArray<KnownBug>,
): ReadonlyArray<LocationMatch> =>
	Arr.flatMap(bugs, (bug) => {
		const touched = new Set(
			Arr.map(
				Arr.filter(bug.touchedFiles, (path) => !isTestPath(path)),
				normalize,
			),
		)
		return Arr.filter(
			Arr.map(findings, (finding) => ({
				bug: bug.id,
				fingerprint: finding.fingerprint,
				verdict: finding.verdict,
				title: finding.title,
				files: Arr.filter(filesOf(finding), (file) => touched.has(file)),
			})),
			(match) => match.files.length > 0,
		).sort((a, b) => Num.subtract(b.files.length, a.files.length))
	})

export type ScoredVerdict = BugVerdict | "unscored"

export interface ScoredBug {
	readonly key: string
	readonly bug: string
	readonly reference: string
	readonly language: Language
	readonly corpus: EvalCase["corpus"]
	readonly verdict: ScoredVerdict
	readonly missReason: string | undefined
}

export interface ScoredRun {
	readonly key: string
	readonly caseId: string
	readonly corpus: EvalCase["corpus"]
	readonly language: Language
	readonly profile: Profile
	readonly budget: number
	readonly bugs: ReadonlyArray<ScoredBug>
	/** Non-rejected records that are none of the run's known bugs. */
	readonly unrelated: number
	readonly spotChecks: Readonly<Record<SpotClass, number>>
	readonly metrics: RunMetrics
}

const VERDICT_RANK = { confirmed: 2, needs_validation: 1, rejected: 0 } satisfies Record<
	Finding["verdict"],
	number
>

/**
 * A bug's verdict: explicit when graded so, else the strongest verdict among its matched records.
 * A known bug that only appears as a rejected record is a miss: the engine saw it and dismissed it.
 */
export const scoreBug = (findings: ReadonlyArray<Finding>, grade: BugGrade | undefined) => {
	if (grade === undefined) return { verdict: "unscored" as const, missReason: undefined }
	const matched = new Set(grade.matched ?? [])
	const best = Arr.filter(findings, (f) => matched.has(f.fingerprint)).reduce<Finding | undefined>(
		(top, f) => (top === undefined || VERDICT_RANK[f.verdict] > VERDICT_RANK[top.verdict] ? f : top),
		undefined,
	)
	const verdict: BugVerdict =
		grade.verdict ??
		(best?.verdict === "confirmed"
			? "hit-confirmed"
			: best?.verdict === "needs_validation"
				? "hit-needs-validation"
				: "miss")
	const missReason =
		grade.missReason ??
		(verdict === "miss" && best?.verdict === "rejected" ? "dismissed-by-validation" : undefined)
	return { verdict, missReason }
}

export const scoreRun = (result: CaseResult, findings: ReadonlyArray<Finding>, grades: Grades): ScoredRun => {
	const bugGrades = Arr.filter(grades.bugs, (g) => g.key === result.key)
	const matchedAll = new Set(Arr.flatMap(bugGrades, (g) => g.matched ?? []))
	const spot = Arr.reduce(
		Arr.filter(grades.spotChecks, (check) => check.key === result.key),
		{
			real: 0,
			plausible: 0,
			"false-positive": 0,
		},
		(acc, check) => ({ ...acc, [check.class]: Num.increment(acc[check.class]) }),
	)
	return {
		key: result.key,
		caseId: result.case.id,
		corpus: result.case.corpus,
		language: result.case.language,
		profile: result.profile,
		budget: result.budget,
		bugs: Arr.map(result.case.bugs, (bug) => ({
			key: result.key,
			bug: bug.id,
			reference: bug.reference,
			language: result.case.language,
			corpus: result.case.corpus,
			...scoreBug(
				findings,
				bugGrades.find((g) => g.bug === bug.id),
			),
		})),
		unrelated: Arr.filter(findings, (f) => f.verdict !== "rejected" && !matchedAll.has(f.fingerprint))
			.length,
		spotChecks: spot,
		metrics: result.metrics,
	}
}

export interface AggregateRow {
	readonly group: string
	readonly runs: number
	readonly bugs: number
	readonly hitConfirmed: number
	readonly hitNeedsValidation: number
	readonly miss: number
	readonly wrongLocation: number
	readonly unscored: number
	/** Hits of either kind over graded bugs; null when none is graded. */
	readonly hitRate: number | null
	readonly unrelated: number
	readonly spotReal: number
	readonly spotPlausible: number
	readonly spotFalsePositive: number
	readonly invocations: number
	readonly inputTokens: number
	readonly outputTokens: number
	readonly costUsd: number
	readonly wallClockSeconds: number
	readonly needsValidation: number
	readonly needsValidationExecutionOnly: number
}

/** Rolls runs up by group: bug verdicts counted per bug, cost and invocations per run. */
export const aggregate = (
	runs: ReadonlyArray<ScoredRun>,
	groupOf: (run: ScoredRun) => string,
): ReadonlyArray<AggregateRow> => {
	const groups = runs.reduce<ReadonlyMap<string, ReadonlyArray<ScoredRun>>>(
		(acc, run) => new Map(acc).set(groupOf(run), [...(acc.get(groupOf(run)) ?? []), run]),
		new Map(),
	)
	return Arr.map(
		[...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
		([group, members]) => {
			const bugs = Arr.flatMap(members, (m) => m.bugs)
			const n = (verdict: ScoredVerdict) => Arr.filter(bugs, (b) => b.verdict === verdict).length
			const sum = (f: (m: ScoredRun) => number) =>
				Arr.reduce(members, 0, (acc, m) => Num.sum(acc, f(m)))
			const graded = Num.subtract(bugs.length, n("unscored"))
			return {
				group,
				runs: members.length,
				bugs: bugs.length,
				hitConfirmed: n("hit-confirmed"),
				hitNeedsValidation: n("hit-needs-validation"),
				miss: n("miss"),
				wrongLocation: n("wrong-location"),
				unscored: n("unscored"),
				hitRate:
					graded === 0
						? null
						: Num.divideUnsafe(Num.sum(n("hit-confirmed"), n("hit-needs-validation")), graded),
				unrelated: sum((m) => m.unrelated),
				spotReal: sum((m) => m.spotChecks.real),
				spotPlausible: sum((m) => m.spotChecks.plausible),
				spotFalsePositive: sum((m) => m.spotChecks["false-positive"]),
				invocations: sum((m) => m.metrics.invocations),
				inputTokens: sum((m) => m.metrics.inputTokens),
				outputTokens: sum((m) => m.metrics.outputTokens),
				costUsd: sum((m) => m.metrics.costUsd),
				wallClockSeconds: sum((m) => m.metrics.wallClockSeconds),
				needsValidation: sum((m) => m.metrics.needsValidation),
				needsValidationExecutionOnly: sum((m) => m.metrics.needsValidationExecutionOnly),
			}
		},
	)
}

/** Expected cost of a run: its budget at the mean observed cost per invocation so far. */
export const estimateCost = (
	budget: number,
	previous: ReadonlyArray<RunMetrics>,
	fallbackPerInvocation: number,
): number => {
	const invocations = Arr.reduce(previous, 0, (acc, m) => Num.sum(acc, m.invocations))
	const cost = Arr.reduce(previous, 0, (acc, m) => Num.sum(acc, m.costUsd))
	return Num.multiply(
		budget,
		invocations === 0 ? fallbackPerInvocation : Num.divideUnsafe(cost, invocations),
	)
}

/** Whether another run fits under the cap, given what was spent and what it should cost. */
export const fitsCap = (spentUsd: number, estimateUsd: number, capUsd: number) =>
	Num.sum(spentUsd, estimateUsd) <= capUsd

const pct = (value: number | null) => (value === null ? "-" : `${Num.round(Num.multiply(value, 100), 0)}%`)
const usd = (value: number) => `$${value.toFixed(2)}`

export const renderTable = (rows: ReadonlyArray<AggregateRow>) =>
	Arr.join(
		[
			"| Group | Runs | Bugs | Hit confirmed | Hit needs_validation | Miss | Wrong location | Unscored | Hit rate | Unrelated | Spot real/plausible/FP | Invocations | Input tok | Output tok | Cost | needs_validation (exec-only) |",
			"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
			...Arr.map(
				rows,
				(r) =>
					`| ${r.group} | ${r.runs} | ${r.bugs} | ${r.hitConfirmed} | ${r.hitNeedsValidation} | ${r.miss} | ${r.wrongLocation} | ${r.unscored} | ${pct(r.hitRate)} | ${r.unrelated} | ${r.spotReal}/${r.spotPlausible}/${r.spotFalsePositive} | ${r.invocations} | ${r.inputTokens} | ${r.outputTokens} | ${usd(r.costUsd)} | ${r.needsValidation} (${r.needsValidationExecutionOnly}) |`,
			),
		],
		"\n",
	)

export const renderRuns = (runs: ReadonlyArray<ScoredRun>) =>
	Arr.join(
		[
			"| Run | Lang | Profile/budget | Bugs (verdict) | Unrelated | Invocations | Wall clock | In/out tokens | Cost | C/NV/R | NV exec-only | Status |",
			"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
			...Arr.map(
				runs,
				(r) =>
					`| ${r.key} | ${r.language} | ${r.profile}/${r.budget} | ${Arr.join(
						Arr.map(
							r.bugs,
							(b) =>
								`${b.reference}: ${b.verdict}${b.missReason === undefined ? "" : ` (${b.missReason})`}`,
						),
						"; ",
					)} | ${r.unrelated} | ${r.metrics.invocations} | ${Num.round(Num.divideUnsafe(r.metrics.wallClockSeconds, 60), 0)}m | ${r.metrics.inputTokens}/${r.metrics.outputTokens} | ${usd(r.metrics.costUsd)} | ${r.metrics.confirmed}/${r.metrics.needsValidation}/${r.metrics.rejected} | ${r.metrics.needsValidationExecutionOnly} | ${r.metrics.status} |`,
			),
		],
		"\n",
	)
