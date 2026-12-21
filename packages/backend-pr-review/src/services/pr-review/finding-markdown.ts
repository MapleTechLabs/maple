/**
 * How one finding reads on GitHub, the same in an inline comment, the summary and the check run:
 * a severity mark, what it is and how much production traffic its file serves, the defect, the trace
 * that leads to it, the fix, and a prompt to hand to a coding agent.
 */
import {
	type GitCommitSha,
	PR_REVIEW_CONFIDENCE_MAX,
	type PrReviewFinding,
	type PrReviewTelemetry,
	type PrReviewTraceStep,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, pipe, String as Str } from "effect"
import { sanitizePrInline, sanitizePrMarkdown } from "./sanitize-markdown"
import { formatCount } from "./telemetry/analyze"

export const SEVERITY_LABEL = {
	critical: "Critical",
	warn: "Warning",
	info: "Note",
} as const satisfies Record<PrReviewFinding["severity"], string>

/** Served by `apps/landing/public/review`. Posted comments keep these URLs: change a mark under a new version. */
const MARKS_URL = "https://maple.dev/review/v1"

/**
 * A mark as GitHub shows it: `<picture>` keeps it from becoming a link to the image. The words next
 * to it say the same, so its alt text is empty and a mark that fails to load leaves nothing behind.
 */
const mark = (name: string, width: number, height: number): string =>
	`<picture><img src="${MARKS_URL}/${name}.svg" width="${width}" height="${height}" align="absmiddle" alt=""></picture>`

const SEVERITY_MARK_NAME = {
	critical: "critical",
	warn: "warning",
	info: "note",
} as const satisfies Record<PrReviewFinding["severity"], string>

/** Three stacked spans, one lit per level: the severity reads without its colour. */
export const severityMark = (severity: PrReviewFinding["severity"]): string =>
	mark(SEVERITY_MARK_NAME[severity], 16, 16)

export const FIXED_MARK = mark("fixed", 16, 16)

/** Ten blocks, lit up to the confidence. */
export const confidenceMeter = (confidence: number): string =>
	mark(`confidence-${Num.clamp({ minimum: 1, maximum: PR_REVIEW_CONFIDENCE_MAX })(confidence)}`, 78, 12)

/** `Observability · SPAN-03`, or the bare category for every other lens. */
export const categoryLabel = (finding: { readonly category: string; readonly checkId?: string }): string =>
	finding.checkId === undefined
		? Str.capitalize(finding.category)
		: `${Str.capitalize(finding.category)} · ${finding.checkId}`

export const whereLabel = (finding: {
	readonly path: string
	readonly line: number
	readonly endLine?: number
}) => `${finding.path}:${finding.line}${finding.endLine === undefined ? "" : `-${finding.endLine}`}`

export const escapeHtml = (value: string) =>
	pipe(
		value,
		Str.replace(/&/g, "&amp;"),
		Str.replace(/</g, "&lt;"),
		Str.replace(/>/g, "&gt;"),
		Str.replace(/"/g, "&quot;"),
	)

/** A file at the reviewed commit, by line or range. */
export const blobUrl = (
	repositoryUrl: string,
	headSha: string,
	path: string,
	line?: number,
	endLine?: number,
): string =>
	`${Str.replace(/\/+$/, "")(repositoryUrl)}/blob/${headSha}/${Arr.join(Arr.map(Str.split("/")(path), encodeURIComponent), "/")}${line === undefined ? "" : `#L${line}`}${line === undefined || endLine === undefined ? "" : `-L${endLine}`}`

/**
 * A fenced block whose fence is longer than any backtick run inside it, so code that itself holds
 * a fence (a markdown file, a template string) cannot close the block early.
 */
export const fenced = (content: string, info = ""): ReadonlyArray<string> => {
	const longest = Num.ReducerMax.combineAll([
		0,
		...Arr.map(
			Option.getOrElse(Str.match(/`+/g)(content), () => []),
			(run) => run.length,
		),
	])
	const fence = Str.repeat(Num.ReducerMax.combine(3, Num.increment(longest)))("`")
	return [`${fence}${info}`, content, fence]
}

export interface FindingContext {
	readonly repositoryUrl: string
	readonly headSha: GitCommitSha
	readonly telemetry?: PrReviewTelemetry | undefined
}

/** What the finding's file serves in production. A count alone, so a public repository may show it. */
const trafficLabel = (
	finding: PrReviewFinding,
	telemetry: PrReviewTelemetry | undefined,
): Option.Option<string> =>
	Arr.findFirst(telemetry?.hotFiles ?? [], (file) => file.path === finding.path && file.perDay >= 1).pipe(
		Option.map((file) => `~${formatCount(file.perDay)} calls/day in production`),
	)

/** The labels after the severity: its lens, then its production traffic when Maple measured any. */
export const findingLabels = (finding: PrReviewFinding, context: FindingContext): ReadonlyArray<string> => [
	categoryLabel(finding),
	...Option.toArray(trafficLabel(finding, context.telemetry)),
]

const fileName = (path: string) => Option.getOrElse(Arr.last(Str.split("/")(path)), () => path)

/** The steps to the failure drawn like a trace, each location a link to its line. */
const renderTrace = (
	steps: ReadonlyArray<PrReviewTraceStep>,
	context: FindingContext,
): ReadonlyArray<string> => {
	const labels = Arr.map(steps, (step) => `${fileName(step.path)}:${step.line}`)
	const width = Num.ReducerMax.combineAll(Arr.map(labels, (label) => label.length))
	const last = Num.decrement(steps.length)
	return [
		`<details><summary>Trace the failure · ${steps.length} steps</summary>`,
		"",
		"<pre>",
		...Arr.map(steps, (step, i) => {
			const label = labels[i] ?? ""
			// Inside `<pre>` nothing is markdown: code spans would show their backticks.
			const what = Str.replace(
				/`/g,
				"",
			)(sanitizePrInline(step.what, { repositoryUrl: context.repositoryUrl }))
			const url = blobUrl(context.repositoryUrl, context.headSha, step.path, step.line)
			const rail = i === 0 ? "┌" : i === last ? "└" : "├"
			return `${rail} <a href="${escapeHtml(url)}" title="${escapeHtml(step.path)}">${escapeHtml(label)}</a>${Str.repeat(Num.subtract(width, label.length))(" ")}  ${i === last ? "✕ " : ""}${escapeHtml(what)}`
		}),
		"</pre>",
		"",
		"</details>",
	]
}

/** A sentence, which wraps as text; code, or a tag outside a code span, keeps its fence. */
const isSentence = (text: string): boolean =>
	/^(?:[AI]|[A-Z][a-z]+(?:-\w+)*|`[^`]+`) [^\n]*$/.test(text) &&
	!/<[a-z/!]/i.test(Str.replace(/`[^`]*`/g, "")(text))

const renderSuggestion = (suggestion: string, repositoryUrl: string): ReadonlyArray<string> =>
	isSentence(suggestion)
		? [`**Fix:** ${sanitizePrInline(suggestion, { repositoryUrl })}`]
		: ["**Fix**", "", ...fenced(suggestion)]

/**
 * What a finding says under its title: why it is wrong, the trace, the fix. Only an inline comment
 * can apply a replacement (`applies`), so anywhere else it is a plain block.
 */
export const renderFindingDetail = (
	finding: PrReviewFinding,
	context: FindingContext,
	options: { readonly applies: boolean },
): ReadonlyArray<string> => {
	const body = finding.body
		? sanitizePrMarkdown(finding.body, { repositoryUrl: context.repositoryUrl })
		: ""
	const blocks = [
		...(body ? [[body]] : []),
		...(finding.failureTrace === undefined || finding.failureTrace.length === 0
			? []
			: [renderTrace(finding.failureTrace, context)]),
		...(finding.suggestion && (options.applies || finding.replacement === undefined)
			? [renderSuggestion(finding.suggestion, context.repositoryUrl)]
			: []),
		...(finding.replacement === undefined
			? []
			: [fenced(finding.replacement, options.applies ? "suggestion" : "")]),
	]
	return Arr.flatMap(blocks, (block, i) => (i === 0 ? block : ["", ...block]))
}

/** The trace and the fix as plain text, for a coding agent. */
export const agentFixLines = (finding: PrReviewFinding, repositoryUrl: string): ReadonlyArray<string> => [
	...(finding.failureTrace === undefined || finding.failureTrace.length === 0
		? []
		: [
				"How it fails:",
				...Arr.map(
					finding.failureTrace,
					(step, i) =>
						`${Num.increment(i)}. ${step.path}:${step.line} ${sanitizePrInline(step.what, { repositoryUrl })}`,
				),
			]),
	...(finding.replacement !== undefined
		? ["Replace those lines with:", finding.replacement]
		: finding.suggestion
			? [`Suggested fix: ${finding.suggestion}`]
			: []),
]
