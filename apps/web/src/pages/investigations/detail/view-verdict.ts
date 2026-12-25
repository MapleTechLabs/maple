import type { V2Investigation } from "@maple/domain/http/v2"
import { countLabel, EMPTY_VALUE } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { TONE_FILL, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { reportHeadline } from "@maple/web-data/investigations/display"
import { type IssueSeverity, normalizeRepoFullName } from "@maple/domain/http"
import { ConfidenceMeter } from "../../../kit/InvestigationMarks"
import { SEVERITY_LABEL } from "../../../kit/issue-severity"
import { elapsedBetween } from "./derive"
import { ElapsedClock } from "./ElapsedClock"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { hstackClass, vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type Children<M> = ReadonlyArray<View.Content<M> | string>

const verdictHeading = <M>(h: Html.H<M>, text: string) =>
	Heading(h, { level: 2, variant: "title", leading: "7", className: "[overflow-wrap:anywhere]" }).children(
		text,
	)

const SEVERITY_TEXT_TONE = {
	critical: "crit",
	high: "crit",
	medium: "warn",
	low: "neutral",
} as const satisfies Record<IssueSeverity, Tone>

const shell = <M>(
	h: Html.H<M>,
	accent: string,
	children: ReadonlyArray<View.Content<M> | null>,
	stats: ReadonlyArray<View.Content<M>>,
) =>
	h.div
		.class(
			"flex shrink-0 overflow-hidden rounded-r-xl border bg-card max-lg:flex-col max-lg:rounded-b-xl max-lg:rounded-tr-none",
		)
		.children(
			h.span
				.class(cn("w-[3px] shrink-0 max-lg:h-[3px] max-lg:w-full", accent))
				.attr("aria-hidden", "true"),
			VStack(h, { gap: "3", shrink: true, grow: true, className: "px-7 py-6" }).children(
				Arr.filter(children, (child): child is View.Content<M> => child !== null),
			),
			h.div
				.class(
					"flex w-53 shrink-0 flex-col border-l max-lg:w-full max-lg:flex-row max-lg:flex-wrap max-lg:border-l-0 max-lg:border-t",
				)
				.children(stats),
		)

const stat = <M>(h: Html.H<M>, label: string, children: Children<M>, isLast = false) =>
	VStack(h, {
		gap: "2",
		className: cn(
			"px-6 py-5.5 max-lg:min-w-40 max-lg:flex-1 max-lg:border-b-0 max-lg:py-4",
			isLast ? null : "border-b max-lg:border-r",
		),
	}).children(Eyebrow(h, {}, [label]), Typography(h, { size: "sm", as: "div" }).children(children))

const muted = <M>(h: Html.H<M>, text: string) => Typography(h, { tone: "muted" }).children(text)

const bigStat = <M>(h: Html.H<M>, elapsed: { value: string; unit: string } | null) =>
	elapsed === null
		? muted(h, EMPTY_VALUE)
		: StatFigure(h, {
				value: elapsed.value,
				unit: elapsed.unit,
				valueClassName: "text-foreground",
			})

/** A heading never ends in a full stop, even when it is a promoted summary sentence. */
const asHeading = (text: string | null): string | null =>
	text === null ? null : Str.replace(/\.$/, "")(Str.trim(text))

const repeatsHeading = (heading: string | null, text: string): boolean =>
	Str.trim(text).length === 0 || asHeading(text) === heading

const body = <M>(h: Html.H<M>, heading: string | null, text: string) =>
	repeatsHeading(heading, text)
		? null
		: h.p
				.class(
					"max-w-xl text-pretty font-prose text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]",
				)
				.children(text)

const mechanism = <M>(h: Html.H<M>, heading: string | null, text: string) =>
	repeatsHeading(heading, text)
		? null
		: h.div
				.class("mt-1 border-l-2 pl-4")
				.children(
					h.p
						.class(
							"max-w-xl whitespace-pre-line text-pretty font-prose text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]",
						)
						.children(text),
				)

// Identifiers: backticked spans, SCREAMING_SNAKE names, service-like kebab names (checkout-api)
// and short commit shas (hex with a digit and a letter). The rest of an action is prose.
const IDENTIFIER = new RegExp(
	Arr.join(
		[
			"(`[^`]+`",
			"\\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\\b",
			"\\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:api|svc|service|worker|gateway|web|server|proxy|db|queue|consumer|producer)\\b",
			"\\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{5,40}\\b)",
		],
		"|",
	),
)

// A chip followed by punctuation ("checkout-api's", "8f21c,") drops its right padding, so the
// punctuation sits against the identifier instead of after a gap.
const PUNCTUATION_AFTER = /^['’.,;:!?)]/

const actionText = <M>(h: Html.H<M>, action: string): Children<M> => {
	const parts = Arr.filter(Str.split(IDENTIFIER)(action), (part) => part.length > 0)
	return Arr.map(parts, (part, index) =>
		IDENTIFIER.test(part)
			? InlineCode(
					h,
					PUNCTUATION_AFTER.test(parts[Num.increment(index)] ?? "") ? { className: "pr-px" } : {},
				).children(Str.replace(/^`|`$/g, "")(part))
			: part,
	)
}

const nextActions = <M>(h: Html.H<M>, actions: ReadonlyArray<string>) =>
	actions.length === 0
		? null
		: VStack(h, { gap: "2.5", className: "mt-2 border-t pt-4" }).children(
				Eyebrow(h, {}, ["What to do"]),
				h.ol.class(vstackClass({ gap: "2" })).children(
					Arr.map(actions, (action, index) =>
						HStack(h, {
							as: "li",
							align: "baseline",
							gap: "3",
							className: "font-prose text-sm leading-6 text-foreground",
						})
							.key(String(index))
							.children(
								Typography(h, {
									size: "xs",
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(String(Num.increment(index))),
								h.span
									.class("min-w-0 [overflow-wrap:anywhere]")
									.children(actionText(h, action)),
							),
					),
				),
			)

const partialList = <M>(
	h: Html.H<M>,
	label: string,
	items: ReadonlyArray<string>,
	iconName: "CircleXmarkIcon" | "CircleQuestionIcon",
	tone: string,
): View.Content<M> | null => {
	if (items.length === 0) return null
	return VStack(h, { gap: "2", shrink: true }).children(
		Eyebrow(h, {}, [label]),
		VStack(h, { gap: "1.5", as: "ul" }).children(
			Arr.map(items, (item) =>
				HStack(h, { as: "li", align: "stretch", gap: "2", className: cn("text-sm leading-6", tone) })
					.key(item)
					.children(
						Icon(h, iconName, {
							size: 14,
							className: "mt-0.5 shrink-0 text-foreground-subtle",
						}),
						h.span.class("min-w-0").children(item),
					),
			),
		),
	)
}

/** What the run eliminated and what it could not check, side by side. Null when it recorded neither. */
const checkedLists = <M>(
	h: Html.H<M>,
	report: V2Investigation["report"],
	className: string,
): View.Content<M> | null => {
	const lists = Arr.filter(
		[
			partialList(h, "Ruled out", report?.ruledOut ?? [], "CircleXmarkIcon", "text-foreground"),
			partialList(
				h,
				"Couldn't check",
				report?.unchecked ?? [],
				"CircleQuestionIcon",
				"text-muted-foreground",
			),
		],
		(list): list is View.Content<M> => list !== null,
	)
	return lists.length === 0
		? null
		: h.div.class(cn("grid gap-x-8 gap-y-5 lg:grid-cols-2", className)).children(lists)
}

const diagnosed = <M>(h: Html.H<M>, investigation: V2Investigation) => {
	const report = investigation.report
	if (report === null)
		return shell(
			h,
			"bg-border",
			[
				Eyebrow(h, { as: "div" }, ["No diagnosis recorded"]),
				Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					"The pass finished without attaching a report. Run it again to try for a cause.",
				),
			],
			[stat(h, "Confidence", [ConfidenceMeter(h, investigation.confidence)], true)],
		)
	const heading = asHeading(reportHeadline(report))
	const severity = report.severityAssessment
	return shell(
		h,
		"bg-primary",
		[
			Eyebrow(h, { as: "div", tone: "primary" }, ["Suspected cause"]),
			verdictHeading(h, heading ?? ""),
			body(h, heading, report.summary),
			mechanism(h, heading, report.suspectedCause),
			nextActions(h, report.suggestedActions),
			checkedLists(h, report, "mt-2 border-t pt-4"),
		],
		[
			stat(h, "Confidence", [ConfidenceMeter(h, report.confidence)]),
			stat(h, "AI severity", [
				// A warning glyph, so a red "High" severity never reads as the green bar-glyph "High" confidence.
				severity
					? HStack(h, {
							as: "span",
							gap: "1.5",
							className: cn("font-medium", TONE_TEXT[SEVERITY_TEXT_TONE[severity]]),
						}).children(
							Icon(h, "CircleWarningIcon", { size: 12, className: "shrink-0" }),
							SEVERITY_LABEL[severity],
						)
					: muted(h, EMPTY_VALUE),
			]),
			...(report.suspectCommit === undefined ? [] : [suspectCommitStat(h, report.suspectCommit)]),
			stat(
				h,
				"Time to diagnosis",
				[bigStat(h, elapsedBetween(diagnosisStartOf(investigation), investigation.diagnosed_at))],
				true,
			),
		],
	)
}

type SuspectCommit = NonNullable<NonNullable<V2Investigation["report"]>["suspectCommit"]>

/** The commit the diagnosis blames, short, and linked to GitHub when the repository is known. */
const suspectCommitStat = <M>(h: Html.H<M>, commit: SuspectCommit) => {
	const short = Str.slice(0, 7)(commit.sha)
	const repo = commit.repo === undefined ? null : normalizeRepoFullName(commit.repo)
	return stat(h, "Suspect commit", [
		repo === null
			? Typography(h, { mono: true }).children(short)
			: TextLink(h, { href: `https://github.com/${repo}/commit/${commit.sha}`, isMono: true })
					.attrs({ target: "_blank", rel: "noopener noreferrer", title: `${repo}@${commit.sha}` })
					.children(short),
		...(repo === null
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "div", truncate: true }).children(repo)]),
	])
}

const STALL_MS = 90_000

const silenceLabel = (ms: number): string => {
	const minutes = Math.floor(Num.divideUnsafe(ms, 60_000))
	return minutes < 1 ? "under a minute" : minutes === 1 ? "a minute" : `${minutes} minutes`
}

/** The pass's steps, the last one live; a silent run goes still and says so. */
const runProgress = <M>(h: Html.H<M>, investigation: V2Investigation, nowMs: number, className: string) => {
	const progress = investigation.progress
	const isRunning = investigation.status === "investigating"
	const silentFor =
		progress === null ? 0 : Num.ReducerMax.combine(0, Num.subtract(nowMs, progress.updatedAt))
	const isStalled = isRunning && silentFor > STALL_MS
	const steps = progress?.steps ?? []
	if (steps.length === 0)
		return isRunning
			? HStack(h, {
					gap: "2.5",
					className: typographyClass({ size: "xs", tone: "muted", className }),
				}).children(StatusDot(h, { tone: "live", size: "sm" }), "Starting the pass")
			: null
	return VStack(h, { gap: "2.5", className }).children(
		Eyebrow(h, { as: "div", className: hstackClass({ gap: "2", align: "baseline" }) }, [
			h.span(countLabel(progress?.stepCount ?? 0, "step")),
			...(isStalled
				? [
						Typography(h, { tone: "faint" }).attr("aria-hidden", "true").children("·"),
						h.span
							.class("text-severity-warn normal-case tracking-normal")
							.children(`no step for ${silenceLabel(silentFor)}`),
					]
				: []),
		]),
		h.ol.class("flex flex-col").children(
			Arr.map(steps, (step, index) => {
				const isLast = index === Num.decrement(steps.length)
				return HStack(h, { as: "li", align: "baseline", gap: "2.5", className: "py-1 text-xs" })
					.key(`${step.at}-${step.tool}-${index}`)
					.children(
						StatusDot(h, {
							tone: "custom",
							size: "sm",
							className: cn(
								"translate-y-[-2px]",
								isLast && isRunning && !isStalled
									? "bg-primary"
									: isLast && isStalled
										? TONE_FILL.warn
										: "bg-foreground-faint",
							),
						}),
						h.span
							.class(
								cn(
									typographyClass({ truncate: true, className: "min-w-0 flex-1" }),
									isLast && isRunning ? "text-foreground" : "text-muted-foreground",
								),
							)
							.attr("title", step.label)
							.children(step.label),
					)
			}),
		),
	)
}

const investigating = <M>(h: Html.H<M>, investigation: V2Investigation, nowMs: number) => {
	const start = toEpochMs(passStartOf(investigation))
	return shell(
		h,
		"bg-primary",
		[
			Eyebrow(h, { as: "div", tone: "primary", className: "flex flex-wrap items-center gap-2" }, [
				HStack(h, { gap: "1.5", as: "span" }).children(
					StatusDot(h, { tone: "live" }),
					"Investigating",
				),
			]),
			verdictHeading(h, "Maple is gathering evidence."),
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "leading-6" }).children(
				"One agent is working this question: reading the traces, logs and metrics around it and testing the likely explanations.",
			),
			runProgress(h, investigation, nowMs, "mt-1 border-t pt-4"),
		],
		[
			stat(h, "Elapsed", [
				Number.isFinite(start)
					? ElapsedClock(h, {
							key: "verdict-elapsed",
							props: { sinceMs: start, nowMs, variant: "stat" },
						})
					: bigStat(h, null),
			]),
			stat(h, "Confidence", [muted(h, "Pending")], true),
		],
	)
}

/** A run again restarts the clock: `created_at` stays at the first pass. */
const passStartOf = (investigation: V2Investigation) => investigation.started_at ?? investigation.created_at

/** A later run that failed leaves the diagnosis standing: its start is not the diagnosis's. */
const diagnosisStartOf = (investigation: V2Investigation) => {
	const start = passStartOf(investigation)
	return investigation.diagnosed_at !== null && toEpochMs(start) > toEpochMs(investigation.diagnosed_at)
		? investigation.created_at
		: start
}

const ranForOf = (investigation: V2Investigation) =>
	elapsedBetween(passStartOf(investigation), investigation.updated_at)

const failed = <M>(h: Html.H<M>, investigation: V2Investigation, nowMs: number) =>
	shell(
		h,
		"bg-severity-error",
		[
			Eyebrow(h, { as: "div", tone: "error" }, ["No diagnosis"]),
			verdictHeading(h, "The pass ended without a diagnosis"),
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "leading-6" }).children(
				"No report was recorded. Retry to run the pass again.",
			),
			investigation.error
				? HStack(h, {
						gap: "3",
						align: "start",
						className: "rounded-md border border-severity-error-a3 bg-severity-error-a1 p-3",
					}).children(
						Badge(h, {
							variant: "crit",
							size: "xs",
							mono: true,
							className: "mt-0.5",
						}).children("reason"),
						h.code
							.class("min-w-0 break-words font-mono text-xs leading-5 text-foreground")
							.children(investigation.error),
					)
				: null,
			runProgress(h, investigation, nowMs, "mt-1 border-t pt-4"),
		],
		[
			stat(h, "Ran for", [bigStat(h, ranForOf(investigation))]),
			stat(h, "Confidence", [muted(h, "None")], true),
		],
	)

const inconclusive = <M>(h: Html.H<M>, investigation: V2Investigation) => {
	const report = investigation.report
	const ruledOut = report?.ruledOut ?? []
	const headline =
		asHeading(reportHeadline(report)) ?? "No cause was established, and this run recorded no partial"
	return shell(
		h,
		"bg-severity-warn",
		[
			Eyebrow(h, { as: "div", tone: "warning", className: "flex flex-wrap items-center gap-2" }, [
				"Partial result",
				Typography(h, { tone: "faint" }).attr("aria-hidden", "true").children("·"),
				h.span("No cause established"),
			]),
			verdictHeading(h, headline),
			report === null ? null : body(h, headline, report.summary),
			checkedLists(h, report, "mt-1"),
		],
		[
			stat(h, "Ran for", [bigStat(h, ranForOf(investigation))]),
			stat(h, "Ruled out", [
				Typography(h, { tone: "foreground", numeric: true }).children(String(ruledOut.length)),
			]),
			stat(
				h,
				"Confidence",
				[report === null ? muted(h, EMPTY_VALUE) : ConfidenceMeter(h, "low")],
				true,
			),
		],
	)
}

export const VerdictCard = <M>(h: Html.H<M>, investigation: V2Investigation, nowMs: number) => {
	switch (investigation.status) {
		case "investigating":
			return investigating(h, investigation, nowMs)
		case "inconclusive":
			return inconclusive(h, investigation)
		case "failed":
			return failed(h, investigation, nowMs)
		default:
			return diagnosed(h, investigation)
	}
}
