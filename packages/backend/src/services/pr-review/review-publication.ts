import {
	GitCommitSha,
	PrReviewFinding,
	mergeStepKey,
	mergeStepTag,
	PR_REVIEW_COMMENT_MARKER_PREFIX,
	type PrReviewMergeStep,
	PrReviewId,
	PrReviewReport,
	type PrReviewSeverity,
	openContractBreaks,
	PR_REVIEW_CONFIDENCE_LABEL,
	PR_REVIEW_CONFIDENCE_MAX,
	PR_REVIEW_FAILURE_COPY,
	PR_REVIEW_FAILURE_NEEDS_FIX,
	DEFAULT_REVIEWER_MENTION,
	PrReviewFailureReason,
	confidencePrReview,
	type PrReviewAutoApproval,
	prReviewConfidenceTone,
	type PullRequestCheckAnnotation,
	type PullRequestReviewComment,
	type PullRequestApprovalOutcome,
	type PullRequestReviewPublication,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { sanitizePrInline, sanitizePrMarkdown } from "./sanitize-markdown"
import { renderTelemetryMarkdown, escapeCell } from "./telemetry/render"
import { SEVERITY_RANK, type TrackedFinding } from "./findings"

/** The name the check run carries on the pull request's checks tab. */
export const PR_REVIEW_CHECK_NAME = "Maple / review"

const severityLevel = (severity: PrReviewFinding["severity"]): PullRequestCheckAnnotation["level"] => {
	switch (severity) {
		case "critical":
			return "failure"
		case "warn":
			return "warning"
		case "info":
			return "notice"
	}
}

/** Earlier findings the summary carries: still open at this head, or fixed by it. */
export interface CarriedFindings {
	readonly open: ReadonlyArray<TrackedFinding>
	readonly resolved: ReadonlyArray<TrackedFinding>
	/** Defects fixed since the last whole-diff pass; they hold confidence at 8. */
	readonly uncheckedFixes?: number
}

const NO_CARRIED: CarriedFindings = { open: [], resolved: [] }

const verdictTitle = (report: PrReviewReport, carried: CarriedFindings): string => {
	const issues = Num.sum(
		Arr.filter(report.findings, (finding) => finding.severity !== "info").length,
		Arr.filter(carried.open, (finding) => finding.severity !== "info").length,
	)
	if (issues > 0) return `${issues} ${issues === 1 ? "issue" : "issues"} to address`
	switch (report.verdict) {
		case "not_applicable":
			return "Nothing to review"
		default:
			return "No issues found"
	}
}

/**
 * The hidden line one review's comment is found by. Keyed on the review, so its "reviewing" notice
 * is replaced by its own result, and the next review of the pull request starts a comment of its own.
 * `attempt` counts repeats of a finished review of the same head, which reuse its row.
 */
export const prReviewCommentMarker = (reviewId: PrReviewId, attempt = 0): string =>
	`${PR_REVIEW_COMMENT_MARKER_PREFIX}${reviewId} ${attempt} -->`

const STATUS_OPEN = "<!-- maple-pr-review:status "
const STATUS_CLOSE = "<!-- /maple-pr-review:status -->"

/** Opens a notice and names the head it is about: `<!-- maple-pr-review:status reviewing <sha> -->`. */
const StatusMarker = Schema.TemplateLiteralParser([
	STATUS_OPEN,
	Schema.Literals(["reviewing", "failed", "superseded"]),
	" ",
	Schema.String,
	" -->",
])
const encodeStatusMarker = Schema.encodeSync(StatusMarker)
const decodeStatusMarker = Schema.decodeUnknownOption(StatusMarker)

/** Whether a comment carries the "reviewing" notice of this head, the only notice anything replaces. */
const isReviewing = (body: string | undefined, headSha: string): boolean =>
	Option.exists(
		Option.firstSomeOf(Arr.map(Str.split("\n")(body ?? ""), (line) => decodeStatusMarker(line))),
		([, kind, , sha]) => kind === "reviewing" && sha === headSha,
	)

/** Whether a comment carries a status notice (`reviewing`, `failed`, `superseded`) rather than a published review. */
export const isReviewStatusNotice = (body: string | undefined): boolean =>
	Option.isSome(
		Option.firstSomeOf(Arr.map(Str.split("\n")(body ?? ""), (line) => decodeStatusMarker(line))),
	)

/** What a review's comment says before its result replaces it. */
export const PrReviewStatusNotice = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("reviewing"),
		headSha: GitCommitSha,
	}),
	Schema.Struct({
		kind: Schema.Literal("failed"),
		headSha: GitCommitSha,
		reason: Schema.optionalKey(PrReviewFailureReason),
	}),
	Schema.Struct({ kind: Schema.Literal("superseded"), headSha: GitCommitSha }),
]).pipe(Schema.toTaggedUnion("kind"))
export type PrReviewStatusNotice = typeof PrReviewStatusNotice.Type

/** "The review of `abc1234` could not finish. It ran out of time before it filed a report." */
const failedSentence = (sha: string, reason: PrReviewFailureReason | undefined): string =>
	`The review of ${sha} could not finish.${reason === undefined ? "" : ` ${PR_REVIEW_FAILURE_COPY[reason]}`}`

/** How to run it again: a key or config problem has to be fixed first, so it is not "try again". */
const retryHint = (reason: PrReviewFailureReason | undefined, mention: string, where = ""): string =>
	reason !== undefined && PR_REVIEW_FAILURE_NEEDS_FIX.has(reason)
		? `Once that is fixed, comment \`${mention} review\`${where} to run it again.`
		: `Comment \`${mention} review\`${where} to try again.`

/**
 * A review's comment while it has no result: the notice alone, under the review's marker.
 *
 * `undefined` leaves the comment alone: a failure or a supersede only replaces its
 * own "reviewing" notice, so a late one cannot overwrite a summary that was already published.
 * `null` deletes it: a superseded review's notice is noise next to the newer review's comment.
 */
export const withReviewStatus = (
	existing: string | undefined,
	marker: string,
	notice: PrReviewStatusNotice,
	mention: string,
): string | null | undefined => {
	// Only a "reviewing" notice opens a comment; everything after it replaces that notice.
	if (!PrReviewStatusNotice.guards.reviewing(notice) && !isReviewing(existing, notice.headSha)) {
		return undefined
	}
	if (PrReviewStatusNotice.guards.superseded(notice)) return null
	const sha = `\`${Str.slice(0, 7)(notice.headSha)}\``
	const lines = PrReviewStatusNotice.guards.reviewing(notice)
		? [
				"> [!NOTE]",
				`> ⏳ **Maple is reviewing this pull request** at ${sha}. This comment updates with the review when it finishes.`,
			]
		: ["> [!WARNING]", `> ${failedSentence(sha, notice.reason)} ${retryHint(notice.reason, mention)}`]
	const status = encodeStatusMarker([STATUS_OPEN, notice.kind, " ", notice.headSha, " -->"])
	return Arr.join([marker, status, ...lines, STATUS_CLOSE], "\n")
}

/** What the review's check run says before a result replaces it. */
export const reviewCheckFor = (notice: PrReviewStatusNotice, mention: string) => {
	const sha = `\`${Str.slice(0, 7)(notice.headSha)}\``
	const run = { name: PR_REVIEW_CHECK_NAME, headSha: notice.headSha }
	return PrReviewStatusNotice.match(notice, {
		reviewing: () => ({
			...run,
			state: { status: "in_progress" as const },
			title: "Reviewing",
			summary: `Maple is reviewing ${sha}. The result lands here and in the review comment when it finishes.`,
		}),
		// Neutral, like every other result: the review informs, it never blocks a merge.
		failed: ({ reason }) => ({
			...run,
			state: { status: "completed" as const, conclusion: "neutral" as const },
			title: "Review could not finish",
			summary: `${failedSentence(sha, reason)} ${retryHint(reason, mention, " on the pull request")}`,
		}),
		superseded: () => ({
			...run,
			state: { status: "completed" as const, conclusion: "skipped" as const },
			title: "Superseded by a newer push",
			summary: `A newer commit replaced ${sha} before its review finished; the latest commit is reviewed instead.`,
		}),
	})
}

/** The check a push gets once its pull request has used the repository's automatic reviews. */
export const pausedCheckFor = (headSha: string, limit: number, mention: string, outsideAuthor: boolean) => ({
	name: PR_REVIEW_CHECK_NAME,
	headSha,
	state: { status: "completed" as const, conclusion: "skipped" as const },
	title: "Automatic reviews paused",
	summary: `${
		outsideAuthor
			? "Pull requests from outside contributors get one automatic review."
			: `This pull request has had ${limit} ${limit === 1 ? "review" : "reviews"}, the repository's limit for pushes.`
	} A maintainer can comment \`${mention} review\` on the pull request to review \`${Str.slice(0, 7)(headSha)}\`.`,
})

const SEVERITY_LABEL = {
	critical: "Critical",
	warn: "Warning",
	info: "Note",
} as const satisfies Record<PrReviewFinding["severity"], string>

/** A colored marker per severity, so the level reads at a glance in a comment, a check, and a summary. */
const SEVERITY_MARK = {
	critical: "🔴",
	warn: "🟠",
	info: "🔵",
} as const satisfies Record<PrReviewFinding["severity"], string>

/** The GitHub alert an inline comment sits in: red, orange, blue. */
const SEVERITY_ALERT = {
	critical: "CAUTION",
	warn: "WARNING",
	info: "NOTE",
} as const satisfies Record<PrReviewFinding["severity"], string>

/** Green when safe, amber when it needs a look, red when risky. */
const CONFIDENCE_MARK = { safe: "🟢", attention: "🟡", risky: "🔴" } as const
const confidenceMark = (confidence: number) => CONFIDENCE_MARK[prReviewConfidenceTone(confidence)]

/** `observability · SPAN-03`, or the bare category for every other lens. */
const categoryLabel = (finding: { readonly category: string; readonly checkId?: string }): string =>
	finding.checkId === undefined ? finding.category : `${finding.category} · ${finding.checkId}`

export interface ReviewMarkdownInput {
	readonly report: PrReviewReport
	readonly partial: boolean
	readonly headSha: GitCommitSha
	/** The repository's web URL, for line links; GitHub Enterprise included. */
	readonly repositoryUrl: string
	readonly carried?: CarriedFindings
	/** How the footer tells people to address the reviewer; the App's login. */
	readonly mention?: string
	/** The repository fails the check on a broken telemetry contract. */
	readonly blocking?: boolean
	/** A public repository's summary is world-readable: its telemetry section names nothing. */
	readonly isPrivate: boolean
	/** Why the review did not auto-approve, said under the score; absent when it did or never asked. */
	readonly notApproved?: ReadonlyArray<string>
}

const bySeverity = <F extends { readonly severity: PrReviewSeverity }>(findings: ReadonlyArray<F>) =>
	[...findings].sort((a, b) => Num.subtract(SEVERITY_RANK[b.severity], SEVERITY_RANK[a.severity]))

const escapeHtml = (value: string) =>
	Str.replace(
		/"/g,
		"&quot;",
	)(Str.replace(/>/g, "&gt;")(Str.replace(/</g, "&lt;")(Str.replace(/&/g, "&amp;")(value))))

/**
 * A fenced block whose fence is longer than any backtick run inside it, so code that itself holds
 * a fence (a markdown file, a template string) cannot close the block early.
 */
const fenced = (content: string, info = ""): ReadonlyArray<string> => {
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

/** Text for inside `<summary>`, where GitHub renders no markdown: code spans become `<code>`. */
const summaryHtml = (value: string) => Str.replace(/`([^`]+)`/g, "<code>$1</code>")(escapeHtml(value))

const whereLabel = (finding: { readonly path: string; readonly line: number; readonly endLine?: number }) =>
	`${finding.path}:${finding.line}${finding.endLine === undefined ? "" : `-${finding.endLine}`}`

/** Unread files the summary names; the rest are counted. */
const LISTED_UNREVIEWED = 30

/**
 * Every finding of the review as one block to paste into a coding agent, most severe first. It
 * names the commit, since the branch may have moved by the time someone pastes it.
 */
const copyAllFindings = (
	findings: ReadonlyArray<PrReviewFinding>,
	headSha: string,
	repositoryUrl?: string,
): string =>
	Arr.join(
		[
			`Findings from an automated review of commit ${headSha}. Verify each one against the current code before changing anything, fix only those that still apply, and keep each fix to the lines it names.`,
			...Arr.map(bySeverity(findings), (finding) => {
				const title = sanitizePrMarkdown(finding.title, { repositoryUrl })
				const body = finding.body ? sanitizePrMarkdown(finding.body, { repositoryUrl }) : ""
				return Arr.join(
					[
						`${finding.handle === undefined ? "" : `${finding.handle} · `}${SEVERITY_LABEL[finding.severity]} · ${categoryLabel(finding)} · ${whereLabel(finding)}`,
						title,
						...(body ? [body] : []),
						...(finding.replacement !== undefined
							? ["Replace those lines with:", finding.replacement]
							: finding.suggestion
								? [`Suggested fix: ${finding.suggestion}`]
								: []),
					],
					"\n",
				)
			}),
		],
		"\n\n---\n\n",
	)

const MERGE_STEP_LABEL = {
	secret: "Secret",
	env: "Env var",
	migration: "Migration",
	warehouse: "Warehouse",
	infra: "Infra",
	manual: "Manual",
} as const satisfies Record<PrReviewMergeStep["kind"], string>

/**
 * What has to happen outside the diff before merge, as a task list people tick off on the comment.
 * Right under the summary: it is what gets forgotten, and it is not a finding against the code.
 */
export const renderBeforeMerge = (
	steps: ReadonlyArray<PrReviewMergeStep>,
	fileUrl: (path: string, line?: number) => string,
	repositoryUrl?: string,
): ReadonlyArray<string> =>
	steps.length === 0
		? []
		: [
				"### Before merge",
				"",
				...Arr.map(steps, (step) => {
					const where =
						step.path === undefined
							? ""
							: ` · [\`${step.line === undefined ? step.path : `${step.path}:${step.line}`}\`](${fileUrl(step.path, step.line)})`
					const by =
						step.done === true && step.doneBy !== undefined ? ` · ticked by @${step.doneBy}` : ""
					const title = sanitizePrInline(step.title, { repositoryUrl })
					// The tag ties a tick to the step, whichever review's comment it is ticked on.
					return `- [${step.done === true ? "x" : " "}] **${MERGE_STEP_LABEL[step.kind]}** · ${title}${where}${by} ${mergeStepTag(step.key ?? mergeStepKey(step))}`
				}),
				"",
			]

/**
 * What the pull request is told when an approval could not be withdrawn: Maple no longer stands
 * behind it, and only a person can take it down now.
 */
export const renderWithdrawalFailure = (reason: string): string =>
	`${WITHDRAWAL_FAILURE_MARKER}\n` +
	`**Maple could not withdraw its approval of this pull request** (${reason}). ` +
	"If an approval from Maple still shows on it, someone with write access should dismiss it before merging."

/** Hidden first line of that notice: one comment per pull request, rewritten on a later failure. */
export const WITHDRAWAL_FAILURE_MARKER = "<!-- maple-pr-approval-not-withdrawn -->"

/** Hidden first line of the merge reminder. */
export const MERGE_REMINDER_MARKER = "<!-- maple-pr-merge-steps -->"

/** What a pull request merged without: the steps nobody ticked, as a plain list. */
export const renderMergeReminder = (
	steps: ReadonlyArray<Pick<PrReviewMergeStep, "kind" | "title">>,
	repositoryUrl?: string,
): string =>
	Arr.join(
		[
			MERGE_REMINDER_MARKER,
			`**Merged with ${steps.length === 1 ? "1 step" : `${steps.length} steps`} from "Before merge" still open.** If ${steps.length === 1 ? "it is" : "they are"} done, tick ${steps.length === 1 ? "it" : "them"} on the review comment; if not, now is the time.`,
			"",
			...Arr.map(
				steps,
				(step) =>
					`- **${MERGE_STEP_LABEL[step.kind]}** · ${sanitizePrInline(step.title, { repositoryUrl })}`,
			),
		],
		"\n",
	)

/**
 * The review as markdown, most important first: the confidence and what decides it, a short summary
 * and what the change does, then each finding by severity as a collapsed entry whose title reads as
 * the defect, what earlier reviews raised, and (collapsed) what was checked. One renderer for the check run and the
 * pull request comment, so the two never disagree; the comment adds a heading.
 */
export const renderReviewMarkdown = (input: ReviewMarkdownInput & { readonly heading: boolean }): string => {
	const { report } = input
	const carried = input.carried ?? NO_CARRIED
	const clean = (value: string) => sanitizePrMarkdown(value, { repositoryUrl: input.repositoryUrl })
	const inline = (value: string) => sanitizePrInline(value, { repositoryUrl: input.repositoryUrl })
	const lineUrl = (finding: { readonly path: string; readonly line: number; readonly endLine?: number }) =>
		`${Str.replace(/\/+$/, "")(input.repositoryUrl)}/blob/${input.headSha}/${Arr.join(Arr.map(Str.split("/")(finding.path), encodeURIComponent), "/")}#L${finding.line}${finding.endLine === undefined ? "" : `-L${finding.endLine}`}`
	const fileUrl = (path: string, line?: number) =>
		`${Str.replace(/\/+$/, "")(input.repositoryUrl)}/blob/${input.headSha}/${Arr.join(Arr.map(Str.split("/")(path), encodeURIComponent), "/")}${line === undefined ? "" : `#L${line}`}`
	const observable = Arr.filter(report.coverage, (unit) => unit.instrumented).length

	const confidence = confidencePrReview(report, carried.open, input.partial, carried.uncheckedFixes ?? 0)
	// The comment is what people read on every push; inventories and evidence stay on the check run.
	const comment = input.heading

	// Confidence leads, like the check title: one number, then what decides it and what went in.
	const refused =
		input.notApproved === undefined || input.notApproved.length === 0
			? undefined
			: `Not auto-approved: ${inline(Arr.join(input.notApproved, " · "))}`
	const lines: Array<string> = []
	if (input.heading) lines.push("## Maple review", "")
	if (confidence === undefined) {
		lines.push(`**Nothing to review**${refused === undefined ? "" : `<br><sub>${refused}</sub>`}`, "")
	} else {
		// An early end is already the warning below; the reason would only say it again.
		const reason =
			confidence.reason !== undefined && confidence.cappedBy !== "partial"
				? inline(confidence.reason)
				: undefined
		lines.push(
			`${confidenceMark(confidence.confidence)} **Confidence ${confidence.confidence}/${PR_REVIEW_CONFIDENCE_MAX}** · ${PR_REVIEW_CONFIDENCE_LABEL[confidence.confidence]}${reason === undefined || reason === "" ? "" : `. ${reason}`}`,
			// A refusal joins the factors' line: a check summary does not break on a bare newline.
			`<sub>${Arr.join(confidence.factors, " · ")}${refused === undefined ? "" : `<br>${refused}`}</sub>`,
			"",
		)
	}
	if (input.partial)
		lines.push("> [!WARNING]", "> This review ended early; what follows is what it established.", "")
	if (report.summary) {
		const summary = clean(report.summary)
		if (summary) lines.push(summary, "")
	}
	if (report.keyChanges !== undefined && report.keyChanges.length > 0) {
		lines.push(...Arr.map(report.keyChanges, (change) => `- ${inline(change)}`), "")
	}
	lines.push(...renderBeforeMerge(report.beforeMerge ?? [], fileUrl, input.repositoryUrl))
	if (report.findings.length > 0) {
		lines.push("### Findings", "")
		for (const finding of bySeverity(report.findings)) {
			const handle = finding.handle === undefined ? "" : `${finding.handle} · `
			lines.push(
				`<details><summary>${SEVERITY_MARK[finding.severity]} <b>${SEVERITY_LABEL[finding.severity]}</b> · ${escapeHtml(handle)}${summaryHtml(inline(finding.title))}</summary>`,
				"",
				`${categoryLabel(finding)} · [\`${whereLabel(finding)}\`](${lineUrl(finding)})`,
				"",
			)
			if (finding.body) {
				const body = clean(finding.body)
				if (body) lines.push(body, "")
			}
			// A plain fence: `suggestion` blocks only apply inside an inline review comment.
			const fix = finding.replacement ?? finding.suggestion
			if (fix) lines.push(...fenced(fix), "")
			lines.push("</details>", "")
		}
		// Right under the findings, not at the bottom: handing them to a coding agent is the next step.
		if (input.heading) {
			lines.push(
				`<details><summary>🤖 <b>Prompt to fix ${report.findings.length === 1 ? "this finding" : `all ${report.findings.length} findings`} with an AI agent</b></summary>`,
				"",
				...fenced(copyAllFindings(report.findings, input.headSha, input.repositoryUrl), "text"),
				"",
				"</details>",
				"",
			)
		}
	}
	if (carried.open.length > 0) {
		lines.push(
			"### Still open from earlier reviews",
			"",
			...Arr.map(
				bySeverity(carried.open),
				(finding) =>
					`- ${SEVERITY_MARK[finding.severity]} **${SEVERITY_LABEL[finding.severity]}** · ${finding.handle} · ${escapeCell(inline(finding.title))} · [\`${whereLabel(finding)}\`](${lineUrl(finding)})`,
			),
			"",
		)
	}
	if (carried.resolved.length > 0) {
		lines.push(
			"### Fixed since the last review",
			"",
			...Arr.map(
				carried.resolved,
				(finding) => `- ✅ ~~${finding.handle} · ${escapeCell(inline(finding.title))}~~`,
			),
			"",
		)
	}
	lines.push(
		...renderTelemetryMarkdown(report.telemetry, {
			blocking: input.blocking === true,
			brief: comment,
			isPrivate: input.isPrivate,
			repositoryUrl: input.repositoryUrl,
		}),
	)
	const checked = comment ? [] : (report.checked ?? [])
	if (checked.length > 0) {
		lines.push(
			"<details><summary>What was checked</summary>",
			"",
			...Arr.map(checked, (item) => `- ${inline(item)}`),
			"",
			"</details>",
			"",
		)
	}
	if (!comment && report.coverage.length > 0) {
		lines.push(
			`<details><summary>Observability coverage: ${observable} of ${report.coverage.length} changes observable</summary>`,
			"",
			"| Change | Kind | Observable | Evidence |",
			"| --- | --- | --- | --- |",
		)
		for (const unit of report.coverage) {
			lines.push(
				`| ${escapeCell(inline(unit.unit))} | ${escapeCell(inline(unit.kind))} | ${unit.instrumented ? "yes" : "no"} | ${escapeCell(inline(unit.evidence))} |`,
			)
		}
		lines.push("", "</details>", "")
	}
	const unreviewed = report.unreviewed ?? []
	if (unreviewed.length > 0) {
		// Names render literally in one code span: backticks cannot break out, newlines and
		// control characters cannot break markdown structure, and `src/www.config.ts` stays intact.
		const codeSpan = (value: string) =>
			`\`${Str.replace(/\p{Cc}+/gu, "")(Str.replace(/[\r\n\t]+/g, " ")(Str.replace(/`/g, "'")(value)))}\``
		lines.push(
			`<details><summary>Files not reviewed (${unreviewed.length})</summary>`,
			"",
			"The review ended before it read these diffs, so nothing above vouches for them.",
			"",
			...Arr.map(unreviewed.slice(0, LISTED_UNREVIEWED), (path) => `- ${codeSpan(path)}`),
			...(unreviewed.length > LISTED_UNREVIEWED
				? [`- and ${Num.subtract(unreviewed.length, LISTED_UNREVIEWED)} more`]
				: []),
			"",
			"</details>",
			"",
		)
	}
	const auditNote = Arr.some(report.findings, (finding) => finding.checkId !== undefined)
		? " Check ids refer to Maple's instrumentation audit."
		: ""
	const onCheck = comment && hasCheckOnlyDetail(report)
	lines.push(
		`<sub>\`${Str.slice(0, 7)(input.headSha)}\` · ${onCheck ? `What was checked, coverage and telemetry details are on the ${PR_REVIEW_CHECK_NAME} check. ` : ""}Reply "won't fix" to dismiss a finding, or mention ${input.mention ?? DEFAULT_REVIEWER_MENTION} to ask about one.${auditNote}</sub>`,
	)
	return Arr.join(lines, "\n")
}

/** Sections only the check run carries; the comment points at it when the review has any. */
const hasCheckOnlyDetail = (report: PrReviewReport): boolean =>
	(report.checked?.length ?? 0) > 0 ||
	report.coverage.length > 0 ||
	(report.telemetry !== undefined &&
		(report.telemetry.hotFiles.length > 0 ||
			report.telemetry.added.length > 0 ||
			report.telemetry.removed.length > 0 ||
			Arr.some(report.telemetry.costNotes, (note) => note.kind === "log")))

/** The check run's summary: the review without a heading, since the check shows its own title. */
export const renderCheckSummary = (input: ReviewMarkdownInput): string =>
	clampSummary(renderReviewMarkdown({ ...input, heading: false }))

/** The pull request comment: the review's marker line, then the review with its heading. */
export const renderSummaryComment = (marker: string, input: ReviewMarkdownInput): string =>
	clampSummary(`${marker}\n${renderReviewMarkdown({ ...input, heading: true })}`)

const SUMMARY_CUT_NOTICE = "\n\n_Summary cut at GitHub's limit; the full review is stored in Maple._"

/**
 * The summary within GitHub's byte budget, notice included.
 *
 * The limit is 65,535 UTF-8 bytes, not characters: a report written in a two-byte script would
 * pass a character count and be refused with a 422, which loses the review post as well since the
 * check run is created first. Cut on a code point boundary so a surrogate pair is never split.
 */
export const clampSummary = (summary: string): string => {
	const encoder = new TextEncoder()
	if (encoder.encode(summary).byteLength <= CHECK_SUMMARY_MAX_BYTES) return summary
	const budget = Num.subtract(CHECK_SUMMARY_MAX_BYTES, encoder.encode(SUMMARY_CUT_NOTICE).byteLength)
	const lines = Str.split("\n")(summary)
	if (lines.length > 1) {
		// Retain only complete lines so truncation never splits an inline code span (such as an
		// unread hostile filename) between image markup and its closing backtick.
		const keptLines: Array<string> = []
		let bytes = 0
		for (const line of lines) {
			const separatorBytes = keptLines.length === 0 ? 0 : 1
			const lineBytes = encoder.encode(line).byteLength
			if (Num.sum(Num.sum(bytes, separatorBytes), lineBytes) > budget) break
			keptLines.push(line)
			bytes = Num.sum(Num.sum(bytes, separatorBytes), lineBytes)
		}
		if (keptLines.length > 0) {
			return `${Arr.join(keptLines, "\n")}${SUMMARY_CUT_NOTICE}`
		}
	}
	let kept = ""
	let bytes = 0
	for (const char of summary) {
		const size = encoder.encode(char).byteLength
		if (Num.sum(bytes, size) > budget) break
		kept = `${kept}${char}`
		bytes = Num.sum(bytes, size)
	}
	return `${kept}${SUMMARY_CUT_NOTICE}`
}

/** GitHub caps a check run's `output.summary`, and a comment body, at 65,535; a little headroom under it. */
const CHECK_SUMMARY_MAX_BYTES = 65_000

/**
 * An inline comment: the defect as a bold claim, where it sits in the review's taxonomy, the
 * reasoning, then the fix. `suggestion` is a sketch in a plain fence; only `replacement`, exact
 * code for the commented range, becomes a ```suggestion block GitHub applies with one click. The
 * closing prompt is the finding restated for a coding agent, so a fix can be handed off verbatim.
 */
const renderComment = (finding: PrReviewFinding, repositoryUrl?: string): string => {
	const title = sanitizePrInline(finding.title, { repositoryUrl })
	const body = finding.body ? sanitizePrMarkdown(finding.body, { repositoryUrl }) : ""
	const lines = [
		`> [!${SEVERITY_ALERT[finding.severity]}]`,
		`> **${title}**`,
		">",
		`> <sub>${Arr.join(
			Arr.filter(
				[finding.handle, SEVERITY_LABEL[finding.severity], categoryLabel(finding)],
				(part) => part !== undefined,
			),
			" · ",
		)}</sub>`,
	]
	if (body) lines.push("", body)
	if (finding.suggestion) lines.push("", ...fenced(finding.suggestion))
	if (finding.replacement !== undefined) lines.push("", ...fenced(finding.replacement, "suggestion"))
	lines.push(
		"",
		"<details><summary>🤖 <b>Prompt to fix with an AI agent</b></summary>",
		"",
		...fenced(agentPrompt(finding, repositoryUrl), "text"),
		"",
		"</details>",
	)
	return Arr.join(lines, "\n")
}

const agentPrompt = (finding: PrReviewFinding, repositoryUrl?: string): string => {
	const title = sanitizePrMarkdown(finding.title, { repositoryUrl })
	const body = finding.body ? sanitizePrMarkdown(finding.body, { repositoryUrl }) : ""
	return Arr.join(
		[
			`In \`${whereLabel(finding)}\`: ${title}.`,
			...(body ? ["", body] : []),
			...(finding.replacement !== undefined
				? ["", "Replace those lines with:", "", finding.replacement]
				: finding.suggestion
					? ["", `Suggested fix: ${finding.suggestion}`]
					: []),
			"",
			"Verify the problem exists at that location before changing it, and keep the fix to those lines.",
		],
		"\n",
	)
}

/**
 * Reply on a resolved finding's thread when a later push reintroduces the same problem.
 * Names the head and location, and carries the new explanation (and any sketch or replacement)
 * so the thread has the current context without opening a second one.
 */
export const renderReopenReply = (
	finding: PrReviewFinding,
	headSha: GitCommitSha,
	repositoryUrl?: string,
): string => {
	const sha = `\`${Str.slice(0, 7)(headSha)}\``
	const where = `\`${whereLabel(finding)}\``
	const body = finding.body ? sanitizePrMarkdown(finding.body, { repositoryUrl }) : ""
	const lines = [`This problem comes back in ${sha} at ${where}.`]
	if (body) lines.push("", body)
	if (finding.suggestion) lines.push("", ...fenced(finding.suggestion))
	if (finding.replacement !== undefined) lines.push("", ...fenced(finding.replacement))
	return Arr.join(lines, "\n")
}

/** A finding with a replacement comments on its whole range, the lines the suggestion replaces. */
const inlineComment = (
	finding: PrReviewFinding,
	key: string | undefined,
	repositoryUrl?: string,
): PullRequestReviewComment => ({
	path: finding.path,
	...(finding.replacement !== undefined && finding.endLine !== undefined
		? { startLine: finding.line, line: finding.endLine }
		: { line: finding.line }),
	body: renderComment(finding, repositoryUrl),
	...Option.match(Option.fromUndefinedOr(key), { onNone: () => undefined, onSome: (key) => ({ key }) }),
})

/**
 * What the review posts: a check run with every finding as an annotation, a summary comment of
 * its own that replaces its "reviewing" notice, and inline comments for new
 * findings at or above the repository's inline threshold (`warn` by default). `keys` maps a
 * finding's handle to the id the posted comment is recorded under.
 */
export const buildPublication = (input: {
	readonly reviewId: PrReviewId
	readonly number: number
	readonly headSha: GitCommitSha
	/** The base commit the review read against: an approval is asked for that base only. */
	readonly baseSha?: GitCommitSha | null
	readonly report: PrReviewReport
	readonly partial: boolean
	readonly repositoryUrl: string
	/** Whether the repository is private; a public one's summary names nothing from telemetry. */
	readonly isPrivate: boolean
	readonly carried?: CarriedFindings
	readonly minInlineSeverity?: PrReviewSeverity
	readonly keys?: ReadonlyMap<string, string>
	/** Reopened handles already replied to and unresolved in their original thread: skip new inline comments. */
	readonly reopenedInThread?: ReadonlySet<string>
	readonly commentAttempt?: number
	readonly mention?: string
	/** Fail the check while a telemetry contract break is open (the repository's setting). */
	readonly blockOnContractBreaks?: boolean
	/** The repository's `autoApprove` decision for this review; absent when the setting is off. */
	readonly approval?: PrReviewAutoApproval
	/** The provider would not give the approval the decision asked for; the comment says why. */
	readonly providerRefusal?: string
}): PullRequestReviewPublication => {
	const { report } = input
	const marker = prReviewCommentMarker(input.reviewId, input.commentAttempt)
	const carried = input.carried ?? NO_CARRIED
	const confidence = confidencePrReview(report, carried.open, input.partial, carried.uncheckedFixes ?? 0)
	const threshold = SEVERITY_RANK[input.minInlineSeverity ?? "warn"]
	const annotations: Array<PullRequestCheckAnnotation> = Arr.map(report.findings, (finding) => ({
		path: finding.path,
		startLine: finding.line,
		endLine: finding.endLine ?? finding.line,
		level: severityLevel(finding.severity),
		title: Str.slice(0, 255)(`${categoryLabel(finding)}: ${finding.title}`),
		message: finding.body || finding.title,
	}))
	const comments: Array<PullRequestReviewComment> = Arr.map(
		Arr.filter(
			report.findings,
			(finding) =>
				SEVERITY_RANK[finding.severity] >= threshold &&
				!(finding.handle !== undefined && input.reopenedInThread?.has(finding.handle)),
		),
		(finding) =>
			inlineComment(
				finding,
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(finding.handle), (handle) => input.keys?.get(handle)),
				),
				input.repositoryUrl,
			),
	)
	const blocking = input.blockOnContractBreaks === true && openContractBreaks(report.telemetry).length > 0
	const markdown = {
		report,
		blocking,
		partial: input.partial,
		headSha: input.headSha,
		repositoryUrl: input.repositoryUrl,
		isPrivate: input.isPrivate,
		carried,
		...Option.match(Option.fromUndefinedOr(input.mention), {
			onNone: () => undefined,
			onSome: (mention) => ({ mention }),
		}),
		...(input.providerRefusal !== undefined
			? { notApproved: [input.providerRefusal] }
			: input.approval === undefined || input.approval.approve
				? undefined
				: { notApproved: input.approval.reasons }),
	}
	const hasIssues = Arr.some(
		[...report.findings, ...carried.open],
		(finding) => finding.severity !== "info",
	)
	return {
		number: input.number,
		headSha: input.headSha,
		checkName: PR_REVIEW_CHECK_NAME,
		// Fixed order, like the scorecard: a check list scans down one column.
		title: Arr.join(
			[
				`Confidence ${confidence === undefined ? "–" : `${confidence.confidence}/${PR_REVIEW_CONFIDENCE_MAX}`}`,
				verdictTitle(report, carried),
			],
			" · ",
		),
		summary: renderCheckSummary(markdown),
		// `failure` only for a repository that asked to block on a broken telemetry contract, a fact
		// rather than an opinion. Otherwise the review informs: green only for a review that
		// finished, found nothing to address and is confident the change is safe.
		conclusion: blocking
			? "failure"
			: hasIssues ||
				  input.partial ||
				  (confidence !== undefined && prReviewConfidenceTone(confidence.confidence) !== "safe")
				? "neutral"
				: "success",
		annotations,
		summaryComment: { marker, body: renderSummaryComment(marker, markdown) },
		// The summary lives in the comment; the review only carries the inline notes.
		reviewBody:
			comments.length === 0
				? null
				: `${comments.length} inline ${comments.length === 1 ? "note" : "notes"} from Maple's review. The score and summary are in the review comment above.`,
		comments,
		...(input.approval === undefined
			? undefined
			: {
					approval: input.approval.approve
						? {
								action: "approve" as const,
								body: approvalBody(input.approval.reason),
								...(input.baseSha == null ? undefined : { baseSha: input.baseSha }),
							}
						: { action: "withdraw" as const, reason: input.approval.reason },
				}),
	}
}

/**
 * Why the provider would not approve what the review cleared, for the comment; `undefined` for an
 * outcome that is not a refusal.
 */
export const providerApprovalRefusal = (outcome: PullRequestApprovalOutcome): string | undefined => {
	switch (outcome) {
		case "approved":
		case "withdrawn":
			return undefined
		case "not_open":
			return "the pull request is no longer open"
		case "draft":
			return "the pull request is a draft"
		case "head_moved":
			return "commits were pushed after this review"
		case "base_moved":
			return "the pull request's base changed after this review read it"
		case "base_not_default":
			return "the pull request does not target the default branch"
		case "too_many_reviews":
			return "the pull request has too many reviews for Maple to find its own approval again"
		case "untrusted_author":
			return "the author cannot push to this repository"
		case "unsupported":
			return "this installation cannot approve pull requests"
	}
}

/** What Maple says when it approves: why, and that the approval does not outlast the change. */
const approvalBody = (reason: string) =>
	`Approved by Maple's review: ${reason} Nothing in it needs a person to read it first. ` +
	"Maple withdraws this approval if a later review of the pull request finds otherwise."
