/**
 * How Maple reviews a pull request, as rules over the wire types in `./pr-review`: normalizing a
 * submission, scoring and confidence, merge-step keys and ticks, reviewer mentions and commands.
 */
import { Number as Num, Array as Arr, Option, Schema, String as Str, Struct } from "effect"
import {
	PrReviewCategory,
	PrReviewChildDismissalSubmission,
	PrReviewCoverageSubmission,
	PrReviewCoverageUnit,
	PrReviewFinding,
	PrReviewFindingDismissalSubmission,
	PrReviewFindingSubmission,
	PrReviewMergeStep,
	PrReviewReplyCommand,
	PrReviewReport,
	PrReviewRepositoryConfig,
	PrReviewRisk,
	PrReviewSeverity,
	PrReviewSubmission,
	PrReviewTelemetryDismissalSubmission,
	PrReviewTestSignal,
	PrReviewTraceStep,
	PrReviewTraceStepSubmission,
	PrReviewVerdict,
} from "./pr-review"
import {
	PR_REVIEW_AUTO_APPROVE_MAX_CHANGED_LINES,
	PR_REVIEW_AUTO_APPROVE_MAX_FILES,
	type PrReviewDiffSignals,
} from "./pr-review-diff"
import { openContractBreaks } from "./pr-review-telemetry"

/**
 * The config a review of one repository runs with: the repository's fields over the
 * organization's. Instructions and ignored paths add up rather than replace, so a repository can
 * only narrow what the organization asked for. Built unchecked: the sum can pass a single field's
 * length cap, which bounds what one form saves, not what a review reads.
 */
export const mergePrReviewConfig = (
	defaults: PrReviewRepositoryConfig | undefined,
	repository: PrReviewRepositoryConfig,
): PrReviewRepositoryConfig => {
	if (defaults === undefined) return repository
	const instructions = Arr.filter(
		Arr.map([defaults.instructions, repository.instructions], (text) => trimmed(text)),
		(text): text is string => text !== undefined && text !== "",
	)
	const ignorePaths = [...new Set([...(defaults.ignorePaths ?? []), ...(repository.ignorePaths ?? [])])]
	const pick = <K extends keyof PrReviewRepositoryConfig>(key: K) =>
		repository[key] !== undefined
			? { [key]: repository[key] }
			: defaults[key] !== undefined
				? { [key]: defaults[key] }
				: undefined
	return new PrReviewRepositoryConfig(
		{
			...(instructions.length > 0 ? { instructions: Arr.join(instructions, "\n\n") } : undefined),
			...(ignorePaths.length > 0 ? { ignorePaths } : undefined),
			...pick("categories"),
			...pick("minInlineSeverity"),
			...pick("reviewDrafts"),
			...pick("reviewExternalContributors"),
			...pick("mapleToolAccess"),
			...pick("dailyLimit"),
			...pick("automaticReviewLimit"),
			...pick("feedbackScope"),
			...pick("blockOnContractBreaks"),
			...pick("postMergeCheck"),
			...pick("autoApprove"),
		},
		{ disableChecks: true },
	)
}

const sameMembers = (a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string> | undefined) => {
	const clean = (items: ReadonlyArray<string> | undefined) =>
		new Set(Arr.filter(Arr.map(items ?? [], Str.trim), Str.isNonEmpty))
	const left = clean(a)
	const right = clean(b)
	return left.size === right.size && Arr.every([...left], (item) => right.has(item))
}

/** Whether two configs differ in what a review reads and files: its instructions, lenses or ignored paths. */
const reviewRulesDiffer = (
	stored: PrReviewRepositoryConfig | undefined,
	next: PrReviewRepositoryConfig | undefined,
): boolean =>
	(trimmed(stored?.instructions) ?? "") !== (trimmed(next?.instructions) ?? "") ||
	// Absent lenses inherit the organization's; an empty list overrides them with every lens.
	(stored?.categories === undefined) !== (next?.categories === undefined) ||
	!sameMembers(stored?.categories, next?.categories) ||
	!sameMembers(stored?.ignorePaths, next?.ignorePaths)

/**
 * Whether saving a repository's config needs `code_review:auto_approve` on top of
 * `code_review:configure`: it turns automatic approval on where it was off, or it changes the
 * instructions, lenses or ignored paths while approval is on before or after the save. Read through
 * the organization's `defaults`, which a repository that says nothing inherits. Turning it off does not.
 */
export const prReviewConfigNeedsAutoApprove = (input: {
	readonly defaults: PrReviewRepositoryConfig | undefined
	readonly stored: PrReviewRepositoryConfig
	readonly next: PrReviewRepositoryConfig
}): boolean => {
	const was = mergePrReviewConfig(input.defaults, input.stored).autoApprove === true
	const willBe = mergePrReviewConfig(input.defaults, input.next).autoApprove === true
	return (willBe && !was) || ((was || willBe) && reviewRulesDiffer(input.stored, input.next))
}

/**
 * The same for the organization's defaults. Their instructions and ignored paths reach every
 * repository, so a change to them also needs it while any reviewed repository approves on its own.
 */
export const prReviewDefaultsNeedAutoApprove = (input: {
	readonly stored: PrReviewRepositoryConfig | undefined
	readonly next: PrReviewRepositoryConfig | undefined
	readonly repositoryApproves: boolean
}): boolean => {
	const was = input.stored?.autoApprove === true
	const willBe = input.next?.autoApprove === true
	return (
		(willBe && !was) ||
		((was || willBe || input.repositoryApproves) && reviewRulesDiffer(input.stored, input.next))
	)
}

/**
 * A step's identity across pushes: the kind and what it is about, or its wording for a reviewer
 * step without a subject. A tick is stored against this key, so it survives a new review comment.
 */
export const mergeStepKey = (step: Pick<PrReviewMergeStep, "kind" | "subject" | "title">): string => {
	const about = step.subject ?? titleSlug(step.title)
	// It is written into an HTML comment: no whitespace, no `--`, no `>`.
	return `${step.kind}:${Str.replace(/>/g, "")(Str.replace(/-{2,}/g, "-")(Str.replace(/\s+/g, "_")(about)))}`
}

const SLUG_MAX = 80

/** FNV-1a of the text, as 8 hex digits: a stable tag for wording a slug cannot tell apart. */
const fnv1a = (text: string): string =>
	Str.padStart(
		8,
		"0",
	)(
		Arr.reduce(
			Array.from(text),
			0x811c9dc5,
			(hash, char) =>
				Math.imul(hash ^ Option.getOrElse(Str.codePointAt(char, 0), () => 0), 0x01000193) >>> 0,
		).toString(16),
	)

/**
 * A reviewer step's title as a key. Split and joined rather than trimmed with `^-+|-+$`, which
 * backtracks on long runs of `-`. A slug cut for length, or one with no ASCII word left, carries a
 * hash of the whole title, so two titles that differ only past the cut or only in non-ASCII words
 * never share a key.
 */
const titleSlug = (title: string): string => {
	const slug = Arr.join(Arr.filter(Str.split(/[^a-z0-9]+/)(Str.toLowerCase(title)), Str.isNonEmpty), "-")
	if (slug.length === 0) return fnv1a(Str.trim(title))
	if (slug.length <= SLUG_MAX && !/\P{ASCII}/u.test(title)) return slug
	return `${Str.slice(0, Num.subtract(SLUG_MAX, 9))(slug)}-${fnv1a(Str.trim(title))}`
}

/** How every review comment starts: `<!-- maple-pr-review <reviewId> <attempt> -->`. */
export const PR_REVIEW_COMMENT_MARKER_PREFIX = "<!-- maple-pr-review "

/** The hidden tag after a rendered step, so a tick is read by key rather than by wording. */
export const mergeStepTag = (key: string): string => `<!-- ms:${key} -->`

const TICK_LINE = /^\s*[-*] \[([ xX])\] .*<!-- ms:(\S+) -->\s*$/

/** The task-list state of every tagged step in a comment body. */
export const parseMergeStepTicks = (body: string): ReadonlyMap<string, boolean> =>
	new Map(
		Arr.getSomes(
			Arr.map(Str.split("\n")(body), (line) =>
				Option.flatMap(Option.fromNullishOr(TICK_LINE.exec(line)), ([, box, key]) =>
					key === undefined ? Option.none() : Option.some([key, box !== " "] as const),
				),
			),
		),
	)

/**
 * The steps an edit ticked or unticked: tagged in both bodies with a different state. A step only
 * one body holds is not a tick, and neither is an edit that left every box alone.
 */
export const mergeStepTickChanges = (
	before: string,
	after: string,
): ReadonlyArray<{ readonly key: string; readonly done: boolean }> => {
	const was = parseMergeStepTicks(before)
	return Arr.getSomes(
		Arr.map([...parseMergeStepTicks(after)], ([key, done]) =>
			Option.flatMap(Option.fromNullishOr(was.get(key)), (previous) =>
				previous === done ? Option.none() : Option.some({ key, done }),
			),
		),
	)
}
const isVerdict = Schema.is(PrReviewVerdict)
const isSeverity = Schema.is(PrReviewSeverity)
const isCategory = Schema.is(PrReviewCategory)
const isTestSignal = Schema.is(PrReviewTestSignal)
const isRisk = Schema.is(PrReviewRisk)

const MAX_FINDINGS = 50
const MAX_COVERAGE = 50
const MAX_TEXT = 4_000
const MAX_SUMMARY = 800
const MAX_KEY_CHANGES = 4
const MAX_CHECKED = 3
const MAX_BEFORE_MERGE = 6
const MAX_BULLET = 200
const MAX_TRACE_STEPS = 5
/** A step is one line of a preformatted block: longer ones scroll sideways on GitHub. */
const MAX_TRACE_TEXT = 90
/** Removed names the reviewer may claim are still emitted; one per contract break is plenty. */
const MAX_DISMISSALS = 20

/** The `maple-audit` check id grammar: a family and a number, or the REN-DUAL-style suffixes. */
const AUDIT_CHECK_ID = /^(RES|STAT|SPAN|MAP|REN|LOG|MET|NAME|PII|LLM|TEL)-(\d{1,2}|[A-Z]+)$/

const toNumber = (value: number | string | null | undefined): number | undefined => {
	const n = typeof value === "string" ? Number(Str.trim(value)) : value
	return n === undefined || n === null || !Number.isFinite(n) ? undefined : n
}

const toBoolean = (value: boolean | string | null | undefined): boolean =>
	typeof value === "string" ? Str.toLowerCase(Str.trim(value)) === "true" : value === true

const decodeFindings = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(PrReviewFindingSubmission)),
)
const decodeCoverage = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(PrReviewCoverageSubmission)),
)
const decodeTrace = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(PrReviewTraceStepSubmission)),
)
const decodeHandles = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeDismissals = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(PrReviewTelemetryDismissalSubmission)),
)
const decodeChildDismissals = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(PrReviewChildDismissalSubmission)),
)
const decodeFindingDismissals = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(PrReviewFindingDismissalSubmission)),
)

/** A lenient list as its items; JSON text that is not a list of them reads as empty. */
const listOf = <A>(
	value: ReadonlyArray<A> | string | null | undefined,
	decode: (text: string) => Option.Option<ReadonlyArray<A>>,
): ReadonlyArray<A> => (typeof value === "string" ? Option.getOrElse(decode(value), () => []) : (value ?? []))

/**
 * Finding handles (`F3`) from a lenient list, uppercased and deduplicated. Text that is not a JSON
 * list is read as handles separated by anything else (`"F1, f2"`).
 */
export const handlesOf = (
	value: ReadonlyArray<string> | string | null | undefined,
): ReadonlyArray<string> => {
	const raw =
		typeof value === "string"
			? Option.getOrElse(decodeHandles(value), () => Str.split(/[^A-Za-z0-9]+/)(value))
			: (value ?? [])
	return [
		...new Set(
			Arr.filter(
				Arr.map(raw, (handle) => Str.toUpperCase(Str.trim(handle))),
				(handle) => /^F\d{1,4}$/.test(handle),
			),
		),
	]
}

const trimmed = (value: string | null | undefined): string | undefined =>
	value == null ? undefined : Str.trim(value)
const trimmedPath = (value: string | null | undefined): string | undefined =>
	value == null ? undefined : Str.replace(/^\/+/, "")(Str.trim(value))
/**
 * A one-word answer without the quotes or emphasis a model wrapped it in: Claude Haiku sends
 * `"covered"`, quotes included.
 */
const wordOf = (value: string | null | undefined): string | undefined =>
	value == null ? undefined : Str.toLowerCase(Str.replace(/^[\s"'`*]+|[\s"'`*]+$/g, "")(value))
/** {@link wordOf} for the verdict, which auto-approval reads: only matching pairs come off, so `clean*` is not `clean`. */
const verdictOf = (value: string | null | undefined): string | undefined => {
	if (value == null) return undefined
	const inner = Str.trim(Str.replace(/^\s*(["'`]|\*{1,2})(.*)\1\s*$/, "$2")(value))
	return inner === value ? Str.toLowerCase(inner) : verdictOf(inner)
}
const clip = (value: string, max = MAX_TEXT) => (value.length > max ? `${Str.slice(0, max)(value)}…` : value)

/** A bullet list as trimmed, non-empty lines; a leading `-` or `*` the model added is dropped. */
const bulletsOf = (
	value: ReadonlyArray<string> | string | null | undefined,
	max: number,
): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(
			Arr.map(listOf(value, decodeHandles), (item) => Str.replace(/^[-*]\s+/, "")(Str.trim(item))),
			(item) => item !== "",
		).slice(0, max),
		(item) => clip(item, MAX_BULLET),
	)

/** Repo-relative with no `.` or `..` segment, which a browser would resolve out of the file link. */
const isPlainPath = (path: string): boolean =>
	Arr.every(Str.split("/")(path), (segment) => segment !== "" && segment !== "." && segment !== "..")

/**
 * The steps to a failure that name a line and say what happens there. Fewer than two is no trace,
 * and a trace over the cap keeps its end, where the failure is.
 */
const failureTraceOf = (
	value: PrReviewFindingSubmission["failureTrace"],
): ReadonlyArray<PrReviewTraceStep> => {
	const steps = Arr.flatMap(listOf(value, decodeTrace), (raw) => {
		const path = trimmedPath(raw.path)
		const line = toNumber(raw.line)
		const what = trimmed(raw.what)
		return !path || !isPlainPath(path) || line === undefined || line < 1 || !what
			? []
			: [new PrReviewTraceStep({ path, line: Math.floor(line), what: clip(what, MAX_TRACE_TEXT) })]
	})
	return steps.length < 2 ? [] : steps.slice(-MAX_TRACE_STEPS)
}

/**
 * One submitted finding as a postable one, or `undefined` when it has no path and positive line,
 * or is an observability finding without a check id from the audit.
 */
export const normalizePrReviewFinding = (raw: PrReviewFindingSubmission): PrReviewFinding | undefined => {
	const path = trimmed(raw.path)
	const line = toNumber(raw.line)
	const rawEndLine = toNumber(raw.endLine)
	if (!path || line === undefined || line < 1) return undefined
	// An id the audit does not have would be posted onto the pull request as if it did.
	const rawCheckId = raw.checkId == null ? undefined : Str.toUpperCase(Str.trim(raw.checkId))
	const checkId = rawCheckId !== undefined && AUDIT_CHECK_ID.test(rawCheckId) ? rawCheckId : undefined
	const rawCategory = wordOf(raw.category)
	const severity = wordOf(raw.severity)
	const category = isCategory(rawCategory)
		? rawCategory
		: checkId === undefined
			? "correctness"
			: Str.startsWith("PII-")(checkId)
				? "security"
				: "observability"
	if (category === "observability" && checkId === undefined) return undefined
	// Observability findings carry their audit id; a security finding keeps only a privacy one.
	const keptCheckId =
		category === "observability" ||
		(category === "security" && checkId !== undefined && Str.startsWith("PII-")(checkId))
			? checkId
			: undefined
	const startLine = Math.floor(line)
	const suggestion = trimmed(raw.suggestion)
	const source = trimmed(raw.source)
	const failureTrace = failureTraceOf(raw.failureTrace)
	const endLine =
		rawEndLine !== undefined && Math.floor(rawEndLine) > startLine ? Math.floor(rawEndLine) : undefined
	return new PrReviewFinding({
		path,
		line: startLine,
		...Option.match(Option.fromUndefinedOr(endLine), {
			onNone: () => undefined,
			onSome: (endLine) => ({ endLine }),
		}),
		category,
		...Option.match(Option.fromUndefinedOr(keptCheckId), {
			onNone: () => undefined,
			onSome: (keptCheckId) => ({ checkId: keptCheckId }),
		}),
		severity: isSeverity(severity) ? severity : "warn",
		title: clip(trimmed(raw.title) || "Review finding", 200),
		body: clip(trimmed(raw.body) || ""),
		...(suggestion ? { suggestion: clip(suggestion) } : undefined),
		// Indentation is part of the code a suggestion commits, so only trailing newlines go.
		...(typeof raw.replacement === "string" && raw.replacement.length <= MAX_TEXT
			? { replacement: Str.replace(/\n+$/, "")(raw.replacement) }
			: undefined),
		...(failureTrace.length > 0 ? { failureTrace } : undefined),
		// Not clipped for display: a citation past the first 200 characters must survive the check.
		...(source ? { source: clip(source) } : undefined),
	})
}

/**
 * Words a finding's body and its sketched fix may take. The posted bodies ran a median of 74 words
 * and most closed by restating the fix printed under them; past these an inline comment reads as an
 * essay. The fix goes in `suggestion` or `replacement`, never in the body.
 */
export const PR_REVIEW_FINDING_WORDS = { body: 60, suggestion: 35 } as const

const wordCount = (text: string | undefined) =>
	Arr.filter(Str.split(/\s+/)(text ?? ""), (word) => word !== "").length

/** What the reviewer is told to cut, or `undefined` for a finding within {@link PR_REVIEW_FINDING_WORDS}. */
export const overlongFinding = (finding: PrReviewFinding): string | undefined => {
	const body = wordCount(finding.body)
	const suggestion = wordCount(finding.suggestion)
	const over = [
		...(body > PR_REVIEW_FINDING_WORDS.body
			? [`its body is ${body} words, over ${PR_REVIEW_FINDING_WORDS.body}`]
			: []),
		...(suggestion > PR_REVIEW_FINDING_WORDS.suggestion
			? [`its suggestion is ${suggestion} words, over ${PR_REVIEW_FINDING_WORDS.suggestion}`]
			: []),
	]
	return over.length === 0
		? undefined
		: `${finding.path}:${finding.line} "${finding.title}": ${Arr.join(over, ", and ")}`
}

/** Most findings one review keeps; the same cap applies to what `record_finding` saves. */
export const PR_REVIEW_MAX_FINDINGS = MAX_FINDINGS

export interface NormalizedPrReviewSubmission {
	readonly report: PrReviewReport
	/** Top-level keys the model supplied, for the span. */
	readonly filled: ReadonlyArray<string>
	/**
	 * Findings dropped for no anchor line, or an observability finding with no audit check id. A
	 * findings list that could not be read at all counts as one.
	 */
	readonly droppedFindings: number
	/** The verdict as the model sent it; `undefined` when it sent none, or one that is not a verdict. */
	readonly submittedVerdict: PrReviewVerdict | undefined
	/** Handles of earlier findings the model says this head fixes, upper-cased and deduplicated. */
	readonly resolved: ReadonlyArray<string>
	/** Where the reviewer says each removed name is still emitted; the service verifies each one. */
	readonly telemetryDismissals: ReadonlyArray<PrReviewTelemetryDismissal>
	/** Child reviewers' findings the reviewer refuted; a dismissal without a reason is dropped. */
	readonly childDismissals: ReadonlyArray<PrReviewChildDismissal>
	/** Earlier findings the reviewer agrees do not hold, by upper-cased handle; one without a reason is dropped. */
	readonly dismissed: ReadonlyArray<PrReviewFindingDismissal>
}

export interface PrReviewFindingDismissal {
	readonly handle: string
	readonly reason: string
}

export interface PrReviewChildDismissal {
	readonly path: string
	readonly line: number
	readonly reason: string
}

export interface PrReviewTelemetryDismissal {
	readonly name: string
	readonly path: string
	readonly line: number
}

/**
 * A submission as a stored report.
 *
 * A finding without a path or a positive line is dropped rather than invented, and so is an
 * observability finding without a check id from the audit; the count is what the span records.
 * An unknown category reads as observability when the finding carries an audit id, correctness
 * otherwise. The verdict is `issues` exactly when a warn or critical finding is retained;
 * otherwise the model's `not_applicable` survives and anything else reads as `clean`.
 */
export const normalizePrReviewSubmission = (submission: PrReviewSubmission): NormalizedPrReviewSubmission => {
	const filled = Arr.filter(Struct.keys(submission), (key) => submission[key] !== undefined)
	const rawFindings = listOf(submission.findings, decodeFindings)
	// Text that is not a list of findings reads as none; what it held is lost, so it is counted.
	const unreadableFindings =
		typeof submission.findings === "string" && Option.isNone(decodeFindings(submission.findings))
	const findings: Array<PrReviewFinding> = []
	for (const raw of rawFindings) {
		const finding = normalizePrReviewFinding(raw)
		if (finding === undefined) continue
		findings.push(finding)
		if (findings.length >= MAX_FINDINGS) break
	}
	const coverage: Array<PrReviewCoverageUnit> = []
	for (const raw of listOf(submission.coverage, decodeCoverage)) {
		const unit = trimmed(raw.unit)
		if (!unit) continue
		coverage.push(
			new PrReviewCoverageUnit({
				unit: clip(unit, 200),
				kind: clip(trimmed(raw.kind) || "other", 60),
				instrumented: toBoolean(raw.instrumented),
				evidence: clip(trimmed(raw.evidence) || ""),
			}),
		)
		if (coverage.length >= MAX_COVERAGE) break
	}
	// A retained warn or critical finding is an issue whatever the model called the verdict; the
	// check run's conclusion and its inline comments must never disagree. The reverse holds too.
	const hasIssues = Arr.some(findings, (finding) => finding.severity !== "info")
	const rawVerdict = verdictOf(submission.verdict)
	const submittedVerdict = isVerdict(rawVerdict) ? rawVerdict : undefined
	const verdict: PrReviewVerdict = hasIssues
		? "issues"
		: submittedVerdict === undefined || submittedVerdict === "issues"
			? "clean"
			: submittedVerdict
	const keyChanges = bulletsOf(submission.keyChanges, MAX_KEY_CHANGES)
	const checked = bulletsOf(submission.checked, MAX_CHECKED)
	const beforeMerge = Arr.map(
		bulletsOf(submission.beforeMerge, MAX_BEFORE_MERGE),
		(title) => new PrReviewMergeStep({ kind: "manual", title, source: "reviewer" }),
	)
	const tests = wordOf(submission.tests)
	const risk = wordOf(submission.risk)
	const rawConfidence = toNumber(submission.confidence)
	const confidence = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(rawConfidence), (rawConfidence) =>
			Num.ReducerMin.combine(
				PR_REVIEW_CONFIDENCE_MAX,
				Num.ReducerMax.combine(1, Num.round(rawConfidence, 0)),
			),
		),
	)
	const confidenceReason = trimmed(submission.confidenceReason)
	const telemetryDismissals = Arr.flatMap(
		listOf(submission.telemetryDismissals, decodeDismissals),
		(raw) => {
			const name = trimmed(raw.name)
			const path = trimmedPath(raw.path)
			const line = toNumber(raw.line)
			return name && path && line !== undefined && line >= 1
				? [{ name, path, line: Num.round(line, 0) }]
				: []
		},
	)
	const dismissed = Arr.flatMap(
		listOf(submission.dismissed, decodeFindingDismissals),
		(raw): ReadonlyArray<PrReviewFindingDismissal> => {
			const handle = handlesOf(raw.handle == null ? [] : [raw.handle])[0]
			const reason = trimmed(raw.reason)
			return handle && reason ? [{ handle, reason: clip(reason, MAX_BULLET) }] : []
		},
	)
	return {
		report: new PrReviewReport({
			verdict,
			summary: clip(trimmed(submission.summary) || "", MAX_SUMMARY),
			...(keyChanges.length > 0 ? { keyChanges } : undefined),
			...(checked.length > 0 ? { checked } : undefined),
			...(beforeMerge.length > 0 ? { beforeMerge } : undefined),
			...(isTestSignal(tests) ? { tests } : undefined),
			...(isRisk(risk) ? { risk } : undefined),
			...Option.match(Option.fromUndefinedOr(confidence), {
				onNone: () => undefined,
				onSome: (confidence) => ({ confidence }),
			}),
			...(confidenceReason ? { confidenceReason: clip(confidenceReason, MAX_BULLET) } : undefined),
			coverage,
			findings,
		}),
		filled,
		droppedFindings: Num.sum(
			Num.subtract(rawFindings.length, findings.length),
			unreadableFindings ? 1 : 0,
		),
		submittedVerdict,
		resolved: handlesOf(submission.resolved).slice(0, MAX_FINDINGS),
		// Bounded and deduplicated: each one costs a file read at the head before it is accepted.
		telemetryDismissals: Arr.dedupeWith(
			telemetryDismissals,
			(item, other) => other.name === item.name && other.path === item.path && other.line === item.line,
		).slice(0, MAX_DISMISSALS),
		childDismissals: Arr.flatMap(listOf(submission.childDismissals, decodeChildDismissals), (raw) => {
			const path = trimmedPath(raw.path)
			const line = toNumber(raw.line)
			const reason = trimmed(raw.reason)
			return path && reason && line !== undefined && line >= 1
				? [{ path, line: Num.round(line, 0), reason: clip(reason, MAX_BULLET) }]
				: []
		}).slice(0, MAX_FINDINGS),
		dismissed: Arr.dedupeWith(dismissed, (item, other) => item.handle === other.handle).slice(
			0,
			MAX_FINDINGS,
		),
	}
}

/** What each finding costs the score, by severity. Stated in the PR comment's footer. */
export const PR_REVIEW_SCORE_PENALTY = { critical: 25, warn: 10, info: 2 } as const

export type PrReviewGrade = "excellent" | "good" | "needs work" | "poor"

/**
 * The review's score out of 100, computed from the findings rather than asked of the model.
 *
 * A model-given number drifts run to run and cannot be explained to the author; this one is 100
 * minus a fixed penalty per finding, so two reviews of the same gaps score the same and the comment
 * can say exactly why.
 */
export const scorePrReview = (
	report: PrReviewReport,
	/** Findings from earlier reviews still open at this head: they count as much as new ones. */
	carriedOpen: ReadonlyArray<{ readonly severity: PrReviewSeverity }> = [],
): { readonly score: number; readonly grade: PrReviewGrade } => {
	const all = [...report.findings, ...carriedOpen]
	const penalty = Arr.reduce(all, 0, (sum, finding) =>
		Num.sum(sum, PR_REVIEW_SCORE_PENALTY[finding.severity]),
	)
	const score = Num.ReducerMax.combine(0, Num.subtract(100, penalty))
	// A real issue is never "excellent", whatever the arithmetic says: the headline must agree
	// with the verdict beside it.
	const hasIssues = Arr.some(all, (finding) => finding.severity !== "info")
	const grade: PrReviewGrade =
		score >= 90 && !hasIssues ? "excellent" : score >= 75 ? "good" : score >= 50 ? "needs work" : "poor"
	return { score, grade }
}

/** The top of the confidence scale. Reports stored before 2026-10-07 were on 1 to 5 and migrated. */
export const PR_REVIEW_CONFIDENCE_MAX = 10

/** What each confidence level tells the author: two levels per band. */
export const PR_REVIEW_CONFIDENCE_LABEL = {
	10: "safe to merge",
	9: "safe to merge",
	8: "likely safe to merge",
	7: "likely safe to merge",
	6: "needs attention",
	5: "needs attention",
	4: "risky as written",
	3: "risky as written",
	2: "do not merge",
	1: "do not merge",
} as const satisfies Record<number, string>

export type PrReviewConfidence = keyof typeof PR_REVIEW_CONFIDENCE_LABEL

/** The band a level reads as: green from 7, amber at 5 and 6, red below. */
export const prReviewConfidenceTone = (confidence: number): "safe" | "attention" | "risky" =>
	confidence >= 7 ? "safe" : confidence >= 5 ? "attention" : "risky"

export interface PrReviewConfidenceResult {
	readonly confidence: PrReviewConfidence
	/** One sentence on what decides the number: the reviewer's, or why a finding held it down. */
	readonly reason: string | undefined
	/** What went into the number, each with the points it took off: `1 warning −1`, `risk medium`. */
	readonly factors: ReadonlyArray<string>
	/** A finding or an early end held the number below what the other signals gave. */
	readonly capped: boolean
	/** What held it down, when something did. */
	readonly cappedBy?: "critical" | "warn" | "partial" | "unread" | "history"
}

/** Unread reviewed files at which a review reads as "needs attention"; fewer hold it at 8. */
export const PR_REVIEW_UNREAD_CAP_FILES = 3

/**
 * What each signal takes off a 10, in whole points. A note costs nothing and medium risk costs
 * nothing: nearly every change is medium, so charging it only made 10 unreachable. High risk costs
 * its point only beside another deduction, so a clean, tested change in a risky area can read 10.
 */
export const PR_REVIEW_CONFIDENCE_DEDUCTION = {
	critical: 3,
	warn: 1,
	tests: { covered: 0, not_needed: 0, partial: 1, missing: 2 },
	risk: { low: 0, medium: 0, high: 1 },
	unobservable: 1,
} as const

/** The lowest a review reads without a critical, a security warning, an early end or unread areas. */
export const PR_REVIEW_CONFIDENCE_FLOOR = 5

const CONFIDENCE_LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const satisfies ReadonlyArray<PrReviewConfidence>

const toConfidence = (value: number): PrReviewConfidence =>
	Arr.filter(CONFIDENCE_LEVELS, (level) => level <= value).at(-1) ?? 1

const findingPhrase = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`

/** A factor as the comment prints it: the points it took off, when it took any. */
const factor = (label: string, points: number) => (points > 0 ? `${label} −${points}` : label)

/**
 * Categories whose warning is a defect in what the change does, not in how it is tested or seen.
 * An open one reads "needs attention": "likely safe to merge" beside a known bug is not true.
 */
export const PR_REVIEW_DEFECT_CATEGORIES: ReadonlySet<string> = new Set([
	"correctness",
	"security",
	"performance",
])

/** A warning or critical in a defect category: one that holds a review at "needs attention". */
export const isPrReviewDefect = (finding: {
	readonly severity: PrReviewSeverity
	readonly category?: string
}) =>
	finding.severity !== "info" &&
	finding.category !== undefined &&
	PR_REVIEW_DEFECT_CATEGORIES.has(finding.category)

/**
 * A finding in a defect category, notes included: what an earlier review of the same pull request
 * counts toward its history once fixed. A bug filed as a note is still a bug the pass found, and on
 * the review corpus counting them made a 9 or 10 rarer before a review that found another.
 */
export const isPrReviewDefectHistory = (finding: { readonly category?: string }) =>
	finding.category !== undefined && PR_REVIEW_DEFECT_CATEGORIES.has(finding.category)

/**
 * The review's confidence that the change is safe to merge, 1 to 10, computed from the report alone
 * so the same findings and signals always give the same number, and the comment can show the sum.
 *
 * It starts at 10 and takes whole points off per critical and warning, for untested behavior, a
 * high-risk area (only beside another deduction) and new work that cannot be observed. Caps hold it down: a critical at 4 (2 with
 * more than one), a security warning at 4, a correctness or performance warning at 6, any other
 * warning at 8, a review that ended early at 6, reviewed files left unread at 8 (6 from three
 * files), and defects fixed since the last pass that read the whole diff at 8: a re-review reads
 * only what changed, and after a fix the next pass found another defect about a quarter of the time.
 * The pass after a fix is due the whole diff, so a clean one lifts this cap.
 * Without a critical, a security warning, an early end or three unread files it never reads under
 * 5. The reviewer's own number is not an input: a concern that should move it is a finding.
 * `undefined` for a pull request with nothing to review.
 */
export const confidencePrReview = (
	report: PrReviewReport,
	carriedOpen: ReadonlyArray<{ readonly severity: PrReviewSeverity; readonly category?: string }> = [],
	partial = false,
	/** Defects ({@link isPrReviewDefectHistory}) fixed since the last pass that read the whole diff. */
	uncheckedFixes = 0,
): PrReviewConfidenceResult | undefined => {
	if (report.verdict === "not_applicable" && report.findings.length === 0 && carriedOpen.length === 0) {
		return undefined
	}
	const all = [...report.findings, ...carriedOpen]
	const count = (severity: PrReviewSeverity) =>
		Arr.filter(all, (finding) => finding.severity === severity).length
	const criticals = count("critical")
	const warns = count("warn")
	const notes = count("info")
	const securityWarn = Arr.some(
		all,
		(finding) => finding.severity === "warn" && finding.category === "security",
	)
	const defectWarn = Arr.findFirst(
		all,
		(finding) =>
			finding.severity === "warn" && finding.category !== "security" && isPrReviewDefect(finding),
	)
	const unobservable = Arr.filter(report.coverage, (unit) => !unit.instrumented).length
	const unread = report.unreviewed?.length ?? 0
	const D = PR_REVIEW_CONFIDENCE_DEDUCTION
	// A high-risk area costs a point only beside another signal: a clean, tested change there is a 10.
	const otherPoints = Num.sum(
		Num.sum(
			Num.sum(Num.multiply(criticals, D.critical), Num.multiply(warns, D.warn)),
			report.tests === undefined ? 0 : D.tests[report.tests],
		),
		unobservable > 0 ? D.unobservable : 0,
	)
	const riskPoints = report.risk === undefined || otherPoints === 0 ? 0 : D.risk[report.risk]

	const deductions: ReadonlyArray<readonly [label: string, points: number]> = [
		...(criticals > 0
			? [[findingPhrase(criticals, "critical"), Num.multiply(criticals, D.critical)] as const]
			: []),
		...(warns > 0 ? [[findingPhrase(warns, "warning"), Num.multiply(warns, D.warn)] as const] : []),
		...(notes > 0 ? [[findingPhrase(notes, "note"), 0] as const] : []),
		...(all.length === 0 ? [["no findings", 0] as const] : []),
		...(report.tests === undefined
			? []
			: [[`tests ${Str.replace("_", " ")(report.tests)}`, D.tests[report.tests]] as const]),
		...(report.risk === undefined ? [] : [[`risk ${report.risk}`, riskPoints] as const]),
		...(report.coverage.length > 0
			? [
					[
						`${Num.subtract(report.coverage.length, unobservable)}/${report.coverage.length} new units observable`,
						unobservable > 0 ? D.unobservable : 0,
					] as const,
				]
			: []),
	]
	const factors = [
		...Arr.map(deductions, ([label, points]) => factor(label, points)),
		...(unread > 0 ? [`${unread} ${unread === 1 ? "file" : "files"} not read`] : []),
		...(uncheckedFixes > 0
			? [
					`${uncheckedFixes} ${uncheckedFixes === 1 ? "fix" : "fixes"} not yet re-checked against the whole diff`,
				]
			: []),
	]
	const total = Arr.reduce(deductions, 0, (sum, [, points]) => Num.sum(sum, points))

	// Every cap that applies; the tightest is what the comment says held it down. A danger cap
	// lifts the floor, so the number can read red.
	const caps: ReadonlyArray<{
		readonly at: number
		readonly by: NonNullable<PrReviewConfidenceResult["cappedBy"]>
		readonly why: string
		readonly danger?: true
	}> = [
		...(criticals > 1
			? [
					{
						at: 2,
						by: "critical" as const,
						why: `${criticals} critical findings are open`,
						danger: true as const,
					},
				]
			: []),
		...(criticals === 1
			? [{ at: 4, by: "critical" as const, why: "a critical finding is open", danger: true as const }]
			: []),
		...(securityWarn
			? [{ at: 4, by: "warn" as const, why: "a security warning is open", danger: true as const }]
			: []),
		...(Option.isSome(defectWarn)
			? [{ at: 6, by: "warn" as const, why: `a ${defectWarn.value.category} warning is open` }]
			: []),
		...(partial
			? [{ at: 6, by: "partial" as const, why: "the review ended early", danger: true as const }]
			: []),
		...(unread > 0
			? [
					{
						at: unread >= PR_REVIEW_UNREAD_CAP_FILES ? 6 : 8,
						by: "unread" as const,
						why: `${unread} reviewed ${unread === 1 ? "file was" : "files were"} not read`,
						...(unread >= PR_REVIEW_UNREAD_CAP_FILES ? { danger: true as const } : undefined),
					},
				]
			: []),
		...(warns > 0 ? [{ at: 8, by: "warn" as const, why: "a warning is open" }] : []),
		...(uncheckedFixes > 0
			? [
					{
						at: 8,
						by: "history" as const,
						why: `${uncheckedFixes === 1 ? "a fix has" : `${uncheckedFixes} fixes have`} not been re-checked against the whole diff yet`,
					},
				]
			: []),
	]
	const binding = Arr.reduce<(typeof caps)[number], (typeof caps)[number] | undefined>(
		caps,
		undefined,
		(tightest, cap) => (tightest === undefined || cap.at < tightest.at ? cap : tightest),
	)
	const cap = binding?.at ?? PR_REVIEW_CONFIDENCE_MAX
	// Ordinary warnings and soft signals say "needs attention" at worst; red is for the capped dangers.
	const floor = Arr.some(caps, (item) => item.danger === true) ? 1 : PR_REVIEW_CONFIDENCE_FLOOR
	const computed = Num.ReducerMax.combine(floor, Num.subtract(PR_REVIEW_CONFIDENCE_MAX, total))
	const confidence = toConfidence(Num.ReducerMin.combine(cap, computed))
	if (binding !== undefined && computed > cap) {
		return {
			confidence,
			reason: `Held at ${cap} because ${binding.why}.`,
			factors,
			capped: true,
			cappedBy: binding.by,
		}
	}
	// The floor is shown like a cap, so the footer's points always add up to the number.
	if (floor > 1 && Num.subtract(PR_REVIEW_CONFIDENCE_MAX, total) < floor) {
		return {
			confidence,
			reason: `Kept at ${floor}: ordinary warnings and soft signals never read below ${floor}.`,
			factors: [...factors, `floor ${floor}`],
			capped: false,
		}
	}
	return { confidence, reason: report.confidenceReason, factors, capped: false }
}
/** How copy addresses the reviewer when the install has no App slug configured. */
export const DEFAULT_REVIEWER_MENTION = "@maple"

/**
 * The reviewer's handle as people should type it: the App's own login, which GitHub autocompletes,
 * so each install names its own App rather than someone else's account.
 */
export const reviewerMention = (appSlug: string | undefined): string =>
	appSlug === undefined || Str.trim(appSlug) === "" ? DEFAULT_REVIEWER_MENTION : `@${Str.trim(appSlug)}`

const escapeRegExp = (value: string) => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(value)

/**
 * How a comment addresses the reviewer: `@maple`, the hosted App's login, or this install's own
 * (`mention`). Not `@maple-dev` or `@maplefoo`, and not inside an email address or a path.
 */
const mentionPattern = (mention: string | undefined): RegExp => {
	const handles = ["maple", "maplelabsapp"]
	const own = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(mention), (mention) => Str.replace(/^@/, "")(mention)),
	)
	if (own !== undefined && own !== "" && !handles.includes(Str.toLowerCase(own)))
		handles.push(escapeRegExp(own))
	return new RegExp(`(^|[^\\w@./-])@(?:${Arr.join(handles, "|")})(?![\\w-])`, "i")
}

/** The comment without quoted lines or fenced code: a quote-reply of `@maple fix` is not a new request. */
const addressedText = (body: string): string =>
	Str.replace(
		/```[\s\S]*?(?:```|$)/g,
		"",
	)(
		Arr.join(
			Arr.filter(Str.split("\n")(body), (line) => !/^\s*>/.test(line)),
			"\n",
		),
	)

/** Whether a comment mentions the reviewer at all, outside quotes and code. */
export const mentionsReviewer = (body: string, mention?: string): boolean =>
	mentionPattern(mention).test(addressedText(body))

/**
 * The command a mention carries: the first word after it, `review` or `fix`, else a question.
 * Read outside quotes and code; `text` is the whole comment, quotes included, for the reply agent.
 */
export const parseReplyCommand = (
	body: string,
	mention?: string,
): { readonly command: PrReviewReplyCommand; readonly text: string } => {
	const cleaned = addressedText(body)
	const match = mentionPattern(mention).exec(cleaned)
	const word =
		match === null
			? undefined
			: /^\s*([a-z]+)\b/i.exec(Str.slice(Num.sum(match.index, match[0].length))(cleaned))?.[1]
	const lowerWord = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(word), Str.toLowerCase))
	const command: PrReviewReplyCommand =
		lowerWord === "review" ? "review" : lowerWord === "fix" ? "fix" : "ask"
	return { command, text: Str.trim(body) }
}

/** The lowest confidence a review may approve at: a clean, low-risk change scores 9 or 10. */
export const PR_REVIEW_AUTO_APPROVE_MIN_CONFIDENCE = 9

/** Why a review did not approve, low-cardinality so it can sit on a span. */
export type PrReviewAutoApprovalRefusal =
	| "partial"
	| "not_whole_diff"
	| "unread"
	| "diff_unavailable"
	| "patchless"
	| "truncated_listing"
	| "truncated_patch"
	| "unreviewed_kinds"
	| "sensitive_paths"
	| "too_large"
	| "ignored_files"
	| "untrusted_settlement"
	| "dismissed"
	| "filtered"
	| "unchecked_fixes"
	| "submitted_verdict"
	| "dropped_findings"
	| "verdict"
	| "findings"
	| "risk"
	| "tests"
	| "merge_steps"
	| "author_ticked_steps"
	| "contract_break"
	| "confidence"

export type PrReviewAutoApproval =
	| { readonly approve: true; readonly reason: string }
	| {
			readonly approve: false
			/** The first unmet condition, for the span. */
			readonly refusal: PrReviewAutoApprovalRefusal
			/** Every unmet condition, so the comment can say all of what stands in the way. */
			readonly reasons: ReadonlyArray<string>
			readonly reason: string
	  }

/** Sensitive paths a refusal names before it counts the rest. */
const SENSITIVE_PATHS_NAMED = 3

const refuse = (
	refusals: Arr.NonEmptyReadonlyArray<readonly [PrReviewAutoApprovalRefusal, string]>,
): PrReviewAutoApproval => {
	const reasons = Arr.map(refusals, ([, reason]) => reason)
	return { approve: false, refusal: refusals[0][0], reasons, reason: Arr.join(reasons, "; ") }
}

/**
 * Whether the review may approve the pull request without a person reading it: its blast radius is
 * low and nothing is left for anyone to do. Every condition must hold, and an unknown reads as no:
 * the pass read the whole diff (not only the commits since the last review) and finished, no file of
 * the diff sits under an ignored path, found no warning or critical (open ones from earlier pushes
 * included), none was ever dismissed on the pull request or held back by the repository's lenses or
 * the team's feedback, rated the risk `low` (auth, tenancy, migrations, billing and concurrency are
 * never low), saw tests cover the change or not need to, left no step before merge open and no
 * telemetry contract broken, and scored {@link PR_REVIEW_AUTO_APPROVE_MIN_CONFIDENCE} or more.
 *
 * The model's word is not enough on its own. Maple's own read of the diff ({@link PrReviewDiffSignals})
 * refuses a file the review could not have read in full, a sensitive path whatever the risk was
 * rated, and a diff past the size caps; and what the model sent has to have been a literal `clean`
 * verdict with no finding dropped as unreadable.
 *
 * A dismissal is a person's judgment that a warning does not hold, often the author's own, so a
 * pull request that had one waits for a person to approve it too.
 *
 * Who wrote the pull request, and whether its head is still the one reviewed, are the provider's
 * to check when it approves: they are facts about the pull request now, not about the report.
 */
export const prReviewAutoApproval = (input: {
	readonly report: PrReviewReport
	readonly carriedOpen?: ReadonlyArray<{ readonly severity: PrReviewSeverity; readonly category?: string }>
	readonly partial?: boolean
	readonly uncheckedFixes?: number
	/** Maple could not read the diff itself, so nothing below about its files was checked. */
	readonly diffUnavailable?: boolean
	/** Files of the diff whose patch GitHub withholds (binary, or too large): no review read them. */
	readonly patchlessFiles?: number
	/** Files of the diff under the repository's ignored paths: the review never read them. */
	readonly ignoredFiles?: number
	/** Maple's own read of the diff: what the review could not have read, and what no review clears. */
	readonly diff?: PrReviewDiffSignals
	/** What the model itself sent, before it was normalized. Absent reads as not clean. */
	readonly submitted?: {
		readonly verdict?: PrReviewVerdict | undefined
		readonly droppedFindings: number
	}
	/** Warnings and criticals settled by word alone, by the author or someone without push access. */
	readonly untrustedSettlements?: number
	/** The pull request's author: a step they ticked themselves still waits for someone else. */
	readonly authorLogin?: string | null
	/** Warnings and criticals on the pull request a person or the reviewer dismissed, ever. */
	readonly dismissedIssues?: number
	/**
	 * Warnings and criticals the repository's lenses or feedback held back, in this review or any
	 * earlier one of the pull request.
	 */
	readonly filteredIssues?: number
}): PrReviewAutoApproval => {
	const { report } = input
	const carriedOpen = input.carriedOpen ?? []
	const uncheckedFixes = input.uncheckedFixes ?? 0
	// An early end says nothing reliable about the rest, so it stands alone.
	if (input.partial === true) return refuse([["partial", "the review ended early"]])
	const steps = report.beforeMerge ?? []
	const openSteps = Arr.filter(steps, (step) => step.done !== true).length
	// A tick with no name on it, or with no author to compare it to, is not known to be someone else's.
	const author = input.authorLogin == null ? undefined : Str.toLowerCase(input.authorLogin)
	const authorTicked = Arr.filter(
		steps,
		(step) =>
			step.done === true &&
			(step.doneBy === undefined || author === undefined || Str.toLowerCase(step.doneBy) === author),
	).length
	const diff = input.diff
	const sensitive = diff?.sensitivePaths ?? []
	const tooManyLines = (diff?.changedLines ?? 0) > PR_REVIEW_AUTO_APPROVE_MAX_CHANGED_LINES
	const tooManyFiles = (diff?.changedFiles ?? 0) > PR_REVIEW_AUTO_APPROVE_MAX_FILES
	const confidence = confidencePrReview(report, carriedOpen, false, uncheckedFixes)
	const checks: ReadonlyArray<readonly [boolean, PrReviewAutoApprovalRefusal, string]> = [
		[report.wholeDiff !== true, "not_whole_diff", "the review read only the commits since the last one"],
		[(report.unreviewed?.length ?? 0) > 0, "unread", "some reviewed files were not read"],
		// No signals from Maple's own read is the same as no read: nothing below could be checked.
		[
			input.diffUnavailable === true || diff === undefined,
			"diff_unavailable",
			"Maple could not read the diff",
		],
		[
			(input.patchlessFiles ?? 0) > 0,
			"patchless",
			"some files have no patch to read (binary, or too large)",
		],
		[
			diff?.truncatedListing === true,
			"truncated_listing",
			"the diff has more files than the review was shown",
		],
		[
			(diff?.truncatedPatchFiles ?? 0) > 0,
			"truncated_patch",
			"some files have a patch longer than the review was shown",
		],
		[
			(diff?.unreviewedKindFiles ?? 0) > 0,
			"unreviewed_kinds",
			"some files are of a kind the review does not read (generated or lockfiles)",
		],
		[
			sensitive.length > 0,
			"sensitive_paths",
			`the diff touches ${Arr.join(sensitive.slice(0, SENSITIVE_PATHS_NAMED), ", ")}${
				sensitive.length > SENSITIVE_PATHS_NAMED
					? ` and ${Num.subtract(sensitive.length, SENSITIVE_PATHS_NAMED)} more sensitive ${Num.subtract(sensitive.length, SENSITIVE_PATHS_NAMED) === 1 ? "path" : "paths"}`
					: ""
			}`,
		],
		[
			tooManyLines || tooManyFiles,
			"too_large",
			tooManyLines
				? `the diff changes ${diff?.changedLines} lines, over ${PR_REVIEW_AUTO_APPROVE_MAX_CHANGED_LINES}`
				: `the diff changes ${diff?.changedFiles} files, over ${PR_REVIEW_AUTO_APPROVE_MAX_FILES}`,
		],
		[(input.ignoredFiles ?? 0) > 0, "ignored_files", "some files are under ignored paths"],
		[
			(input.untrustedSettlements ?? 0) > 0,
			"untrusted_settlement",
			"a warning or critical was settled by the author or by someone without push access",
		],
		[
			(input.dismissedIssues ?? 0) > 0,
			"dismissed",
			"a warning or critical on the pull request was dismissed",
		],
		[
			(input.filteredIssues ?? 0) > 0,
			"filtered",
			"a warning or critical was held back by the repository's rules",
		],
		[uncheckedFixes > 0, "unchecked_fixes", "a fix has not been re-checked against the whole diff"],
		// Only where the report reads clean: any other verdict is refused, and named, just below.
		[
			report.verdict === "clean" && input.submitted?.verdict !== "clean",
			"submitted_verdict",
			"the reviewer did not submit a clean verdict",
		],
		[
			(input.submitted?.droppedFindings ?? 0) > 0,
			"dropped_findings",
			"a finding the reviewer sent could not be read",
		],
		[report.verdict !== "clean", "verdict", `the verdict is ${report.verdict}`],
		[
			Arr.some([...report.findings, ...carriedOpen], (finding) => finding.severity !== "info"),
			"findings",
			"a warning or critical finding is open",
		],
		[report.risk !== "low", "risk", `the risk is ${report.risk ?? "not rated"}`],
		[
			report.tests !== "covered" && report.tests !== "not_needed",
			"tests",
			`tests are ${report.tests ?? "not assessed"}`,
		],
		[
			openSteps > 0,
			"merge_steps",
			openSteps === 1 ? "a step before merge is open" : `${openSteps} steps before merge are open`,
		],
		[
			authorTicked > 0,
			"author_ticked_steps",
			"a step before merge was ticked by the pull request's author",
		],
		[
			openContractBreaks(report.telemetry).length > 0,
			"contract_break",
			"a telemetry contract break is open",
		],
		// No score means a not_applicable verdict, already refused above; naming it twice says nothing.
		[
			confidence !== undefined && confidence.confidence < PR_REVIEW_AUTO_APPROVE_MIN_CONFIDENCE,
			"confidence",
			`confidence is ${confidence?.confidence}, under ${PR_REVIEW_AUTO_APPROVE_MIN_CONFIDENCE}`,
		],
	]
	const refusals = Arr.map(
		Arr.filter(checks, ([failed]) => failed),
		([, refusal, reason]) => [refusal, reason] as const,
	)
	if (Arr.isReadonlyArrayNonEmpty(refusals)) return refuse(refusals)
	// Unreachable (the verdict check refused it), but it narrows `confidence` for the reason.
	if (confidence === undefined) return refuse([["confidence", "the review has no confidence score"]])
	return {
		approve: true,
		reason: `Low blast radius, no open findings and confidence ${confidence.confidence}/${PR_REVIEW_CONFIDENCE_MAX}.`,
	}
}
