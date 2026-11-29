import type {
	SessionCheck,
	SessionCheckStatus,
	SessionChecksReport,
	SessionCoverage,
	SessionCoverageSignal,
	SessionFinding,
} from "@maple/agent-sessions"
import type { AiEvaluationScore } from "@maple/domain/http"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { AsyncData } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { textLink } from "@maple/views/ui/text-link"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { inlineCode } from "@maple/views/ui/inline-code"
import { pressable } from "@maple/views/ui/pressable"
import { statusDot } from "@maple/views/ui/status-dot"
import { tooltipTrigger } from "@maple/views/ui/tooltip-host"
import { Message } from "./message"
import type { Model } from "./model"
import { disclosureChevron } from "./view-kit"
import { scoreText, verdictTone } from "../kit/evals"
import { sectionHeading } from "../../kit/section-heading"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack, vstackClass } from "@maple/views/ui/stack"
import { Array as Arr, String as Str, Option } from "effect"

// Headlines and actions are sentences, so they read in the prose face; codes and values stay mono.

type H = HtmlBuilder<Message>

const STATUS_TONE = { failed: "crit", warning: "warn", passed: "ok", skipped: "neutral" } as const

const STATUS_TEXT = {
	failed: TONE_TEXT.crit,
	warning: TONE_TEXT.warn,
	passed: "text-severity-info",
	skipped: TONE_TEXT.neutral,
} satisfies Record<SessionCheckStatus, string>

const ROW_GRID = "grid grid-cols-[0.75rem_9.5rem_minmax(0,1fr)] items-baseline gap-x-3"

/** `withCode`: backticked spans as code, an odd backtick count left as text. */
const withCode = (h: H, text: string): ReadonlyArray<Html | string> => {
	const parts = Str.split(/`([^`]+)`/)(text)
	const ticks = Option.match(Str.match(/`/g)(text), { onNone: () => 0, onSome: (found) => found.length })
	if (parts.length === 1 || ticks % 2 === 1) return [text]
	return Arr.map(parts, (part, index) =>
		index % 2 === 1 ? inlineCode(h, { variant: "plain", className: "text-inherit" }, [part]) : part,
	)
}

const openSpan = (model: Model, spanId: string) =>
	Message.ClickedSpan({ spanId: model.search.span === spanId ? undefined : spanId })

const verdict = (h: H, model: Model, report: SessionChecksReport): Html => {
	const failed = report.verdict.status === "failed"
	const failingSpanId = report.verdict.spanId
	return hstack(
		h,
		{ align: "start", justify: "between", wrap: true, as: "section", className: "gap-x-6 gap-y-3" },
		[
			vstack(h, { gap: "1", shrink: true }, [
				h.p(
					[h.Class("flex min-w-0 flex-wrap items-baseline gap-x-2 font-semibold text-base")],
					[
						// The outcome only: failing checks carry their own severity under Needs attention.
						statusDot(h, {
							size: "lg",
							tone: failed ? "crit" : "ok",
							className: "self-center",
						}),
						h.span(
							[h.Class(failed ? TONE_TEXT.crit : "text-foreground")],
							[failed ? "Failed" : "Completed"],
						),
					],
				),
			]),
			...(failingSpanId === undefined
				? []
				: [
						button(
							h,
							{
								variant: "outline",
								size: "sm",
								attributes: [
									h.AriaHasPopup("dialog"),
									h.OnClick(openSpan(model, failingSpanId)),
								],
							},
							["Open failing span", icon(h, "ArrowRightIcon")],
						),
					]),
		],
	)
}

const checkDot = (h: H, status: SessionCheckStatus): Html =>
	statusDot(h, {
		tone: status === "skipped" ? "custom" : STATUS_TONE[status],
		className: cn(
			"translate-y-[-1px] justify-self-center",
			status === "skipped" && "border border-muted-foreground",
		),
	})

const evidenceRow = (h: H, model: Model, finding: SessionFinding, status: SessionCheckStatus): Html =>
	pressable(
		h,
		{
			onClick: openSpan(model, finding.spanId),
			className:
				"group flex w-full items-baseline gap-2 rounded-sm px-1.5 py-0.5 text-left font-mono text-xs hover:bg-surface-sunken active:bg-surface-sunken",
			attributes: [h.AriaHasPopup("dialog")],
		},
		[
			h.span(
				[h.Class(cn("shrink-0", STATUS_TEXT[status]))],
				[finding.label, ...(finding.count > 1 ? [` ×${finding.count}`] : [])],
			),
			typography(h, { tone: "subtle", className: "shrink-0" }, [finding.turnText]),
			...(finding.detail === undefined
				? []
				: [typography(h, { tone: "muted", truncate: true, className: "min-w-0" }, [finding.detail])]),
			hstack(
				h,
				{
					gap: "1",
					align: "center",
					as: "span",
					className:
						"ml-auto shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100",
				},
				["inspect", icon(h, "ArrowRightIcon", { size: 12 })],
			),
		],
	)

const checkBlock = (h: H, model: Model, check: SessionCheck): Html => {
	const actionLine = (children: ReadonlyArray<Html | string>) =>
		h.p(
			[h.Class("flex items-start gap-1.5 font-prose text-muted-foreground text-xs leading-relaxed")],
			[
				icon(h, "ArrowRightIcon", {
					size: 12,
					className: "mt-1 shrink-0",
					attributes: [h.AriaHidden(true)],
				}),
				h.span([], children),
			],
		)
	return h.div(
		[h.Key(check.id), h.DataAttribute("testid", `check-${check.id}`), h.Class(cn(ROW_GRID, "py-3"))],
		[
			checkDot(h, check.status),
			h.span([h.Class("truncate font-semibold text-ui")], [check.name]),
			vstack(h, { gap: "1", shrink: true }, [
				h.p([h.Class("font-prose text-ui leading-relaxed")], withCode(h, check.headline)),
				...(check.id === "tool-errors"
					? [
							actionLine([
								"Check the",
								" ",
								textLink(
									h,
									{
										tone: "muted",
										size: "xs",
										weight: "medium",
										className:
											"align-baseline underline decoration-muted-foreground/40 hover:decoration-muted-foreground active:decoration-muted-foreground",
										onClick: Message.ClickedOpenTools(),
									},
									["Tools section"],
								),
								" ",
								"at the bottom of this page for details.",
							]),
						]
					: check.action === undefined
						? []
						: [actionLine(withCode(h, check.action))]),
				...(check.findings.length > 0
					? [
							vstack(
								h,
								{ className: "-ml-1.5 mt-0.5" },
								Arr.map(check.findings, (finding) =>
									evidenceRow(h, model, finding, check.status),
								),
							),
						]
					: []),
			]),
		],
	)
}

const checkFact = (h: H, check: SessionCheck): Html =>
	h.div(
		[h.Key(check.id), h.Class(ROW_GRID)],
		[
			checkDot(h, check.status),
			h.span([h.Class("truncate text-ui")], [check.name]),
			h.span(
				[h.Class("min-w-0 font-prose text-muted-foreground text-xs leading-relaxed")],
				withCode(h, check.headline),
			),
		],
	)

/** Passed / Not checked, open on a clean session until the reader chooses. */
const disclosure = (
	h: H,
	options: Readonly<{
		which: "passed" | "skipped"
		title: string
		status: SessionCheckStatus
		checks: ReadonlyArray<SessionCheck>
		isOpenByDefault: boolean
		choice: boolean | null
		emptySummary: string
	}>,
): Html => {
	const isDisclosable = options.checks.length > 0
	const isExpanded = isDisclosable && (options.choice ?? options.isOpenByDefault)
	const head = [
		disclosureChevron(h, {
			isOpen: isExpanded,
			size: 12,
			className: cn(
				"translate-y-px justify-self-center text-muted-foreground",
				!isDisclosable && "invisible",
			),
		}),
		hstack(h, { gap: "2", align: "baseline", as: "span" }, [
			h.span(
				[
					h.Class(
						cn(
							"font-semibold text-ui",
							isDisclosable ? STATUS_TEXT[options.status] : "text-muted-foreground",
						),
					),
				],
				[options.title],
			),
			typography(h, { size: "xs", tone: "muted", mono: true, numeric: true }, [
				String(options.checks.length),
			]),
		]),
		// Wraps so every collapsed check name stays readable.
		typography(h, { size: "xs", tone: "muted", className: "min-w-0 leading-relaxed" }, [
			!isDisclosable
				? options.emptySummary
				: isExpanded
					? ""
					: Arr.join(
							Arr.map(options.checks, (check) => check.name),
							" · ",
						),
		]),
	]
	if (!isDisclosable) return h.div([h.Class(cn(ROW_GRID, "py-2.5"))], head)
	return vstack(h, {}, [
		pressable(
			h,
			{
				onClick: Message.ToggledChecks({ which: options.which, isOpen: !isExpanded }),
				className: cn(
					ROW_GRID,
					"w-full py-2.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
				),
				attributes: [h.AriaExpanded(isExpanded)],
			},
			head,
		),
		...(isExpanded
			? [
					h.div(
						[h.Class(cn("pt-0.5 pb-3", vstackClass({ gap: "1.5" })))],
						Arr.map(options.checks, (check) => checkFact(h, check)),
					),
				]
			: []),
	])
}

const SIGNAL_MARK = {
	captured: { glyph: "✓", tone: "text-severity-info", says: "captured:" },
	missing: { glyph: "✕", tone: "text-severity-error", says: "not captured:" },
	absent: { glyph: "–", tone: "text-foreground-subtle", says: "nothing to capture:" },
} satisfies Record<SessionCoverageSignal, { glyph: string; tone: string; says: string }>

const NO_MODEL_CALL = "No model call in this session."

/** `coverageSignals`: each signal's label and state, with the title and explanation its tooltip shows. */
const coverageSignals = (
	coverage: SessionCoverage,
): ReadonlyArray<
	Readonly<{ label: string; state: SessionCoverageSignal; title: string; explains: string }>
> => {
	const { usage, turns } = coverage
	return [
		{
			label: "messages",
			state: coverage.messages,
			title: "Messages",
			explains: {
				captured:
					"At least one model call recorded its prompts or its replies. Refusals and Reply length read them.",
				missing:
					"No model call recorded its prompts or replies. Refusals and Reply length go by status codes only.",
				absent: NO_MODEL_CALL,
			}[coverage.messages],
		},
		{
			label: "tool args & results",
			state: coverage.toolPayloads,
			title: "Tool arguments and results",
			explains: {
				captured: "At least one tool call recorded its arguments or result. Tool errors reads them.",
				missing: "No tool call recorded its arguments or result. A failed call has only its status.",
				absent: "No tool was called in this session.",
			}[coverage.toolPayloads],
		},
		{
			label: usage === "absent" || usage === "none" ? "token usage" : `token usage ${usage}`,
			state: usage === "absent" ? "absent" : usage === "none" ? "missing" : "captured",
			title: "Token usage",
			explains:
				usage === "per-call" || usage === "roll-up"
					? "Every model call reported its tokens. Context window and Prompt cache read them."
					: usage === "session-level"
						? "Tokens were reported once for the whole session, not per call. Context window and Prompt cache cannot follow them."
						: usage === "none"
							? "No span reported token usage."
							: NO_MODEL_CALL,
		},
		{
			label: "cost",
			state: coverage.cost,
			title: "Cost",
			explains: {
				captured: "Instrumentation reported a session cost. Not a bill.",
				missing: "No span reported a cost. Maple prices nothing itself.",
				absent: NO_MODEL_CALL,
			}[coverage.cost],
		},
		{
			label:
				turns === "conversation"
					? "turns by conversation id"
					: turns === "agent-root"
						? "turns by agent root"
						: "turns by trace",
			// One turn per trace is the floor, not a turn key; the other two found real turn boundaries.
			state: turns === "conversation" || turns === "agent-root" ? "captured" : "missing",
			title: "Turns",
			explains:
				turns === "conversation"
					? "Turns follow the conversation id on the spans."
					: turns === "agent-root"
						? "Turns follow each agent's root span."
						: "No conversation id or agent root on the spans, so each trace is one turn. Stalls reads a guess.",
		},
	]
}

const coverageLine = (h: H, coverage: SessionCoverage): Html =>
	h.p(
		[h.Class(cn(ROW_GRID, "text-xs"))],
		[
			h.span([], []),
			typography(h, { tone: "muted" }, ["Captured"]),
			hstack(
				h,
				{ align: "stretch", wrap: true, as: "span", className: "gap-x-4 gap-y-1" },
				Arr.map(coverageSignals(coverage), (signal) => {
					const mark = SIGNAL_MARK[signal.state]
					return h.span(
						[
							h.Key(signal.label),
							h.Class(
								cn(
									"flex cursor-default items-baseline gap-1.5",
									signal.state === "captured"
										? "text-muted-foreground"
										: "text-foreground-subtle",
									signal.state === "missing" && "line-through",
								),
							),
							h.DataAttribute("base-ui-tooltip-trigger", ""),
							h.DataAttribute("slot", "tooltip-trigger"),
							h.Tabindex(0),
							...tooltipTrigger(h, `${signal.title}\n${signal.explains}`),
						],
						[
							h.span([h.AriaHidden(true), h.Class(mark.tone)], [mark.glyph]),
							h.span([h.Class("sr-only")], [mark.says]),
							signal.label,
						],
					)
				}),
			),
		],
	)

const scoreCells = (h: H, score: AiEvaluationScore): ReadonlyArray<Html> => [
	statusDot(h, { tone: verdictTone(score), className: "translate-y-[-1px] justify-self-center" }),
	typography(h, { size: "ui", truncate: true, attributes: [h.Title(score.name)] }, [score.name]),
	vstack(h, { gap: "0.5", shrink: true }, [
		typography(h, { size: "xs", mono: true, tone: "foreground" }, [scoreText(score)]),
		...(score.explanation === ""
			? []
			: [
					typography(h, { size: "xs", tone: "muted", className: "line-clamp-2 font-prose" }, [
						score.explanation,
					]),
				]),
	]),
]

/** A score row; one that grades a span opens it, a trace- or session-scope score has none to open. */
const scoreRow = (h: H, openSpanId: string | undefined, score: AiEvaluationScore): Html => {
	const key = h.Key(`${score.name}:${score.spanId}:${score.timestamp}`)
	return score.spanId === ""
		? h.div([key, h.Class(cn(ROW_GRID, "w-full py-2"))], scoreCells(h, score))
		: pressable(
				h,
				{
					onClick: Message.ClickedSpan({
						spanId: openSpanId === score.spanId ? undefined : score.spanId,
					}),
					className: cn(
						ROW_GRID,
						"w-full py-2 text-left hover:bg-surface-sunken active:bg-surface-sunken",
					),
					attributes: [key, h.AriaHasPopup("dialog")],
				},
				scoreCells(h, score),
			)
}

/** The session's eval scores, failing first, each opening its span; nothing when there are none. */
export const sessionScores = (
	h: H,
	scores: ReadonlyArray<AiEvaluationScore>,
	openSpanId: string | undefined,
): ReadonlyArray<Html> => {
	if (scores.length === 0) return []
	const failing = Arr.filter(scores, (score) => score.verdict === "fail")
	const rest = Arr.filter(scores, (score) => score.verdict !== "fail")
	return [
		vstack(h, { gap: "2", as: "section" }, [
			sectionHeading(h, { variant: "eyebrow", as: "h3", title: "Scores", className: "mb-0" }),
			vstack(
				h,
				{ className: "divide-y divide-border border-border border-y" },
				Arr.map([...failing, ...rest], (score) => scoreRow(h, openSpanId, score)),
			),
		]),
	]
}

export const sessionChecks = (h: H, model: Model, report: SessionChecksReport): Html => {
	const attention = Arr.filter(
		report.checks,
		(check) => check.status === "failed" || check.status === "warning",
	)
	const passed = Arr.filter(report.checks, (check) => check.status === "passed")
	const skipped = Arr.filter(report.checks, (check) => check.status === "skipped")
	const isClean = attention.length === 0
	return vstack(h, { gap: "5" }, [
		verdict(h, model, report),
		vstack(h, { gap: "2", as: "section" }, [
			sectionHeading(h, {
				variant: "eyebrow",
				as: "h3",
				title: "Needs attention",
				className: "mb-0",
			}),
			isClean
				? h.p(
						[h.Class("flex items-center gap-2 py-2 font-prose text-ui")],
						[
							icon(h, "CheckIcon", {
								size: 14,
								className: "shrink-0 text-severity-info",
								attributes: [h.AriaHidden(true)],
							}),
							skipped.length === 0
								? "Nothing to fix. Every check below carries what it measured."
								: `Nothing to fix in what could be checked; ${skipped.length === 1 ? "one check" : `${skipped.length} checks`} had no signal to read.`,
						],
					)
				: vstack(
						h,
						{ className: "divide-y divide-border border-border border-y" },
						Arr.map(attention, (check) => checkBlock(h, model, check)),
					),
		]),
		vstack(h, { className: "divide-y divide-border border-border border-y" }, [
			disclosure(h, {
				which: "passed",
				title: "Passed",
				status: "passed",
				checks: passed,
				isOpenByDefault: isClean,
				choice: model.checksChoice.passed,
				emptySummary: "Nothing passed",
			}),
			...(skipped.length > 0
				? [
						disclosure(h, {
							which: "skipped",
							title: "Not checked",
							status: "skipped",
							checks: skipped,
							isOpenByDefault: isClean,
							choice: model.checksChoice.skipped,
							emptySummary: "Every check had the signal it needed",
						}),
					]
				: []),
		]),
		// A failed read says so, with a retry; only a read that found nothing is silent.
		...Option.match(AsyncData.getError(model.scores.data), {
			onSome: (failure) => [
				errorState(h, {
					failure,
					title: "Couldn't load this session's scores",
					variant: "row",
					onRetry: Message.ClickedRetryScores(),
				}),
			],
			onNone: () =>
				sessionScores(
					h,
					Option.getOrElse(AsyncData.getData(model.scores.data), () => []),
					model.search.span,
				),
		}),
		coverageLine(h, report.coverage),
	])
}
