// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview's checks: the verdict, what needs attention, the passed and unchecked disclosures. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type {
	SessionCheck,
	SessionCheckStatus,
	SessionChecksReport,
	SessionFinding,
} from "@maple/agent-sessions"
import type { AiEvaluationScore } from "@maple/domain/http"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack"
import { Array as Arr, Option, String as Str } from "effect"
import { SectionHeading } from "../../../kit/SectionHeading"
import { CoverageLine } from "./Coverage"
import { DisclosureChevron, openSpan } from "./Kit"
import { SessionMessage as Msg, type SessionModel } from "./messages"
import { SessionScores } from "./Scores"

type H = Html.H<Msg>

const STATUS_TONE = { failed: "crit", warning: "warn", passed: "ok", skipped: "neutral" } as const

const STATUS_TEXT = {
	failed: TONE_TEXT.crit,
	warning: TONE_TEXT.warn,
	passed: "text-severity-info",
	skipped: TONE_TEXT.neutral,
} satisfies Record<SessionCheckStatus, string>

export const ROW_GRID = "grid grid-cols-[0.75rem_9.5rem_minmax(0,1fr)] items-baseline gap-x-3"

/** Backticked spans as code, an odd backtick count left as text. */
const withCode = (h: H, text: string): ReadonlyArray<View.Content<Msg> | string> => {
	const parts = Str.split(/`([^`]+)`/)(text)
	const ticks = Option.match(Str.match(/`/g)(text), { onNone: () => 0, onSome: (found) => found.length })
	if (parts.length === 1 || ticks % 2 === 1) return [text]
	return Arr.map(parts, (part, index) =>
		index % 2 === 1 ? InlineCode(h, { variant: "plain", tone: "parent" }).children(part) : part,
	)
}

const Verdict = (h: H, openSpanId: string | undefined, report: SessionChecksReport) => {
	const failed = report.verdict.status === "failed"
	const failingSpanId = report.verdict.spanId
	return HStack(h, {
		align: "start",
		justify: "between",
		wrap: true,
		as: "section",
		className: "gap-x-6 gap-y-3",
	}).children(
		VStack(h, { gap: "1", shrink: true }).children(
			h.p.class("flex min-w-0 flex-wrap items-baseline gap-x-2 font-semibold text-base").children(
				// The outcome only: failing checks carry their own severity under Needs attention.
				StatusDot(h, { size: "lg", tone: failed ? "crit" : "ok", className: "self-center" }),
				h.span
					.class(failed ? TONE_TEXT.crit : "text-foreground")
					.children(failed ? "Failed" : "Completed"),
			),
		),
		failingSpanId !== undefined &&
			Button(h, { variant: "outline", size: "sm" }, ["Open failing span", Icon(h, "ArrowRightIcon")])
				.attr("aria-haspopup", "dialog")
				.on("click", openSpan(openSpanId, failingSpanId)),
	)
}

const CheckDot = (h: H, status: SessionCheckStatus) =>
	StatusDot(h, {
		tone: status === "skipped" ? "custom" : STATUS_TONE[status],
		className: cn(
			"translate-y-[-1px] justify-self-center",
			status === "skipped" && "border border-muted-foreground",
		),
	})

const EvidenceRow = (
	h: H,
	openSpanId: string | undefined,
	finding: SessionFinding,
	status: SessionCheckStatus,
) =>
	Pressable(h, {
		className:
			"group flex w-full items-baseline gap-2 rounded-sm px-1.5 py-0.5 text-left font-mono text-xs hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.attr("aria-haspopup", "dialog")
		.on("click", openSpan(openSpanId, finding.spanId))
		.children(
			h.span
				.class(cn("shrink-0", STATUS_TEXT[status]))
				.children(finding.label, finding.count > 1 ? ` ×${finding.count}` : ""),
			Typography(h, { tone: "subtle", className: "shrink-0" }).children(finding.turnText),
			finding.detail !== undefined &&
				Typography(h, { tone: "muted", truncate: true, className: "min-w-0" }).children(
					finding.detail,
				),
			HStack(h, {
				gap: "1",
				align: "center",
				as: "span",
				className:
					"ml-auto shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100",
			}).children("inspect", Icon(h, "ArrowRightIcon", { size: 12 })),
		)

const ActionLine = (h: H, children: ReadonlyArray<View.Content<Msg> | string>) =>
	h.p
		.class("flex items-start gap-1.5 font-prose text-muted-foreground text-xs leading-relaxed")
		.children(
			Icon(h, "ArrowRightIcon", { size: 12, className: "mt-1 shrink-0" }).attr("aria-hidden", "true"),
			h.span.children(...children),
		)

const CheckBlock = (h: H, openSpanId: string | undefined, check: SessionCheck) =>
	h.div
		.key(check.id)
		.attrs({ "data-testid": `check-${check.id}`, class: cn(ROW_GRID, "py-3") })
		.children(
			CheckDot(h, check.status),
			h.span.class("truncate font-semibold text-ui").children(check.name),
			VStack(h, { gap: "1", shrink: true }).children(
				h.p.class("font-prose text-ui leading-relaxed").children(...withCode(h, check.headline)),
				check.id === "tool-errors"
					? ActionLine(h, [
							"Check the",
							" ",
							TextLinkButton(h, {
								tone: "muted",
								size: "xs",
								weight: "medium",
								className:
									"align-baseline underline decoration-muted-foreground/40 hover:decoration-muted-foreground active:decoration-muted-foreground",
							})
								.on("click", Msg.ClickedOpenTools())
								.children("Tools section"),
							" ",
							"at the bottom of this page for details.",
						])
					: check.action !== undefined && ActionLine(h, withCode(h, check.action)),
				check.findings.length > 0 &&
					VStack(h, { className: "-ml-1.5 mt-0.5" }).children(
						...Arr.map(check.findings, (finding) =>
							EvidenceRow(h, openSpanId, finding, check.status),
						),
					),
			),
		)

const CheckFact = (h: H, check: SessionCheck) =>
	h.div
		.key(check.id)
		.class(ROW_GRID)
		.children(
			CheckDot(h, check.status),
			h.span.class("truncate text-ui").children(check.name),
			h.span
				.class("min-w-0 font-prose text-muted-foreground text-xs leading-relaxed")
				.children(...withCode(h, check.headline)),
		)

type DisclosureOptions = Readonly<{
	which: "passed" | "skipped"
	title: string
	status: SessionCheckStatus
	checks: ReadonlyArray<SessionCheck>
	isOpenByDefault: boolean
	choice: boolean | null
	emptySummary: string
}>

/** Passed / Not checked, open on a clean session until the reader chooses. */
const Disclosure = (h: H, options: DisclosureOptions) => {
	const isDisclosable = options.checks.length > 0
	const isExpanded = isDisclosable && (options.choice ?? options.isOpenByDefault)
	const head = [
		DisclosureChevron(h, {
			isOpen: isExpanded,
			size: 12,
			className: cn(
				"translate-y-px justify-self-center text-muted-foreground",
				!isDisclosable && "invisible",
			),
		}),
		HStack(h, { gap: "2", align: "baseline", as: "span" }).children(
			h.span
				.class(
					cn(
						"font-semibold text-ui",
						isDisclosable ? STATUS_TEXT[options.status] : "text-muted-foreground",
					),
				)
				.children(options.title),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				String(options.checks.length),
			),
		),
		// Wraps so every collapsed check name stays readable.
		Typography(h, { size: "xs", tone: "muted", className: "min-w-0 leading-relaxed" }).children(
			!isDisclosable
				? options.emptySummary
				: isExpanded
					? ""
					: Arr.join(
							Arr.map(options.checks, (check) => check.name),
							" · ",
						),
		),
	] as const
	if (!isDisclosable) return h.div.class(cn(ROW_GRID, "py-2.5")).children(...head)
	return VStack(h).children(
		Pressable(h, {
			className: cn(
				ROW_GRID,
				"w-full py-2.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
			),
		})
			.attr("aria-expanded", isExpanded ? "true" : "false")
			.on("click", Msg.ToggledChecks({ which: options.which, isOpen: !isExpanded }))
			.children(...head),
		isExpanded &&
			h.div
				.class(cn("pt-0.5 pb-3", vstackClass({ gap: "1.5" })))
				.children(...Arr.map(options.checks, (check) => CheckFact(h, check))),
	)
}

export type SessionChecksOptions = Readonly<{
	model: SessionModel
	report: SessionChecksReport
	openSpanId: string | undefined
	/** The scores read: its failure says so with Try again; none yet draws nothing. */
	scores: Readonly<{ failure: LoadFailure | undefined; scores: ReadonlyArray<AiEvaluationScore> }>
}>

export const SessionChecks = (h: H, options: SessionChecksOptions) => {
	const { model, report, openSpanId } = options
	const attention = Arr.filter(
		report.checks,
		(check) => check.status === "failed" || check.status === "warning",
	)
	const passed = Arr.filter(report.checks, (check) => check.status === "passed")
	const skipped = Arr.filter(report.checks, (check) => check.status === "skipped")
	const isClean = attention.length === 0
	return VStack(h, { gap: "5" }).children(
		Verdict(h, openSpanId, report),
		VStack(h, { gap: "2", as: "section" }).children(
			SectionHeading(h, { variant: "eyebrow", as: "h3", title: "Needs attention", className: "mb-0" }),
			isClean
				? h.p
						.class("flex items-center gap-2 py-2 font-prose text-ui")
						.children(
							Icon(h, "CheckIcon", { size: 14, className: "shrink-0 text-severity-info" }).attr(
								"aria-hidden",
								"true",
							),
							skipped.length === 0
								? "Nothing to fix. Every check below carries what it measured."
								: `Nothing to fix in what could be checked; ${skipped.length === 1 ? "one check" : `${skipped.length} checks`} had no signal to read.`,
						)
				: VStack(h, { className: "divide-y divide-border border-border border-y" }).children(
						...Arr.map(attention, (check) => CheckBlock(h, openSpanId, check)),
					),
		),
		VStack(h, { className: "divide-y divide-border border-border border-y" }).children(
			Disclosure(h, {
				which: "passed",
				title: "Passed",
				status: "passed",
				checks: passed,
				isOpenByDefault: isClean,
				choice: model.checksChoice.passed,
				emptySummary: "Nothing passed",
			}),
			skipped.length > 0 &&
				Disclosure(h, {
					which: "skipped",
					title: "Not checked",
					status: "skipped",
					checks: skipped,
					isOpenByDefault: isClean,
					choice: model.checksChoice.skipped,
					emptySummary: "Every check had the signal it needed",
				}),
		),
		// A failed read says so, with a retry; only a read that found nothing is silent.
		options.scores.failure !== undefined
			? ErrorState(h, {
					failure: options.scores.failure,
					title: "Couldn't load this session's scores",
					variant: "row",
					onRetry: Msg.ClickedRetryScores(),
				})
			: SessionScores(h, {
					scores: options.scores.scores,
					openSpanId,
					onSpan: (spanId) => Msg.ClickedSpan({ spanId }),
				}),
		CoverageLine(h, report.coverage),
	)
}
