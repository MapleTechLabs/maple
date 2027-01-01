/** The rule's checks panel: the window's totals, then every recorded evaluation, filterable and paged. */
import type { AlertCheckDocument, AlertRuleDocument } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { formatSignalValue, recordedDisplaySignal } from "@maple/web-data/alerts/form-utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, DateTime, Option, Array as Arr, String as Str } from "effect"
import { docsUrl } from "../../../kit/docs"
import { AlertStatusBadge } from "../../../kit/AlertMarks"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import type { ChecksResponse } from "../../../queries/alert-rule"
import { type CheckStatusFilter, RuleMessage as Msg } from "./messages"
import type { RuleModel } from "./model"

type H = Html.H<Msg>

const checkKey = (check: AlertCheckDocument) => `${check.timestamp}:${check.groupKey}:${check.status}`

const formatBucketRange = (bucket: Readonly<{ start: number; end: number }>, timeZone: string): string => {
	const time = (ms: number) => formatTimeInTimezone(ms, { timeZone })
	return `${time(bucket.start)}–${time(bucket.end)}`
}

const CheckDelta = (h: H, rule: AlertRuleDocument, check: AlertCheckDocument, observed: number) => {
	const delta = Num.subtract(observed, check.threshold)
	if (!Number.isFinite(delta) || delta === 0) return null
	return Badge(h, {
		variant: check.status === "breached" ? "crit" : "muted",
		size: "xs",
		mono: true,
	}).children(delta > 0 ? "+" : "−", formatSignalValue(recordedDisplaySignal(check, rule), Math.abs(delta)))
}

const LABEL = { breached: "Breached", healthy: "Healthy", error: "Failed", skipped: "Skipped" } as const

const ValueCell = (h: H, rule: AlertRuleDocument, check: AlertCheckDocument) =>
	check.status === "error"
		? TruncatedText(
				h,
				{
					text: check.errorMessage ?? "",
					tooltip: "title",
					className: cn("max-w-[320px] text-xs", TONE_TEXT.crit),
				},
				[check.errorMessage ?? "Evaluation failed"],
			)
		: check.observedValue == null
			? Typography(h, { tone: "muted" }).children(EMPTY_VALUE)
			: HStack(h, { gap: "2", align: "baseline" }).children(
					Typography(h, {
						weight: "medium",
						numeric: true,
						tone: check.status === "breached" ? "error" : undefined,
					}).children(formatSignalValue(recordedDisplaySignal(check, rule), check.observedValue)),
					Typography(h, { size: "xs", tone: "subtle", numeric: true }).children(
						"/",
						" ",
						formatSignalValue(recordedDisplaySignal(check, rule), check.threshold),
					),
					CheckDelta(h, rule, check, check.observedValue),
				)

const CheckRow = (
	h: H,
	rule: AlertRuleDocument,
	check: AlertCheckDocument,
	isGrouped: boolean,
	timeZone: string,
	nowMs: number,
) => {
	const state =
		check.status === "breached" || check.status === "error"
			? "firing"
			: check.status === "healthy"
				? "ok"
				: "pending"
	const transitionTone =
		check.incidentTransition === "opened"
			? "crit"
			: check.incidentTransition === "resolved"
				? "info"
				: "neutral"
	return TableRow(
		h,
		cn(
			check.status === "breached" && "bg-severity-error/[0.04]",
			check.status === "error" && "bg-severity-warn/[0.05]",
		),
	).children(
		TableCell(h, typographyClass({ size: "xs", numeric: true }))
			.attr("title", `Evaluated in ${check.evaluationDurationMs}ms`)
			.children(Timestamp(h, { value: check.timestamp, timeZone, nowMs, withYear: true })),
		TableCell(h).children(AlertStatusBadge(h, state, { label: LABEL[check.status] })),
		TableCell(h).children(ValueCell(h, rule, check)),
		TableCell(h, typographyClass({ tone: "muted", numeric: true }))
			.attr("title", check.sampleCount.toLocaleString("en-US"))
			.children(formatNumber(check.sampleCount)),
		isGrouped &&
			TableCell(h, typographyClass({ tone: "muted", mono: true })).children(
				h.span
					.attrs({ class: "block max-w-[180px] truncate", title: check.groupKey || "all" })
					.children(check.groupKey || "all"),
			),
		TableCell(h).children(
			check.incidentTransition === "none"
				? Typography(h, { tone: "muted" }).children(EMPTY_VALUE)
				: Badge(h, { variant: "outline", textTone: transitionTone }).children(
						Str.capitalize(check.incidentTransition),
					),
		),
	)
}

const NoChecks = (h: H) =>
	Empty(h, "py-12").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CheckIcon", { size: 18 })),
			EmptyTitle(h).children("No checks in this window"),
			EmptyDescription(h).children(
				"No evaluations were recorded in this window. Try widening the range, or wait for the scheduler to record the next check.",
			),
		),
		DocsLink(h, docsUrl("alertRules")),
	)

export type ChecksPanelInputs = Readonly<{
	rule: AlertRuleDocument
	page: ChecksResponse | null
	isLoading: boolean
	timeZone: string
}>

export const ChecksPanel = (h: H, model: RuleModel, inputs: ChecksPanelInputs) => {
	const { rule, timeZone } = inputs
	if (inputs.isLoading)
		return h.div
			.class("space-y-4")
			.children(
				Skeleton(h, { className: "h-24 w-full" }),
				Skeleton(h, { className: "h-48 w-full" }),
				Skeleton(h, { className: "h-64 w-full" }),
			)
	const loaded = new Map(
		Arr.map(
			[...(inputs.page?.checks ?? []), ...model.extraChecks],
			(check) => [checkKey(check), check] as const,
		),
	)
	const loadedChecks = [...loaded.values()]
	if (loadedChecks.length === 0) return NoChecks(h)
	const summary = inputs.page?.summary.totals
	const totals =
		summary === undefined
			? {
					breached: Arr.filter(loadedChecks, (c) => c.status === "breached").length,
					healthy: Arr.filter(loadedChecks, (c) => c.status === "healthy").length,
					skipped: Arr.filter(loadedChecks, (c) => c.status === "skipped").length,
					errored: Arr.filter(loadedChecks, (c) => c.status === "error").length,
					transitions: Arr.filter(loadedChecks, (c) => c.incidentTransition !== "none").length,
					total: loadedChecks.length,
				}
			: {
					breached: summary.breached,
					healthy: summary.healthy,
					skipped: summary.skipped,
					errored: summary.error,
					transitions: summary.transitions,
					total: summary.total,
				}
	const bucket = model.selectedBucket
	const rowSource = bucket != null ? model.bucketChecks : loadedChecks
	const filtered =
		model.checkStatusFilter === "all"
			? rowSource
			: Arr.filter(rowSource, (c) => c.status === model.checkStatusFilter)
	const times = Arr.filter(
		Arr.map(
			rowSource,
			(c) => Option.getOrUndefined(DateTime.make(c.timestamp))?.epochMilliseconds ?? Number.NaN,
		),
		(t) => Number.isFinite(t),
	).sort((a, b) => Num.subtract(b, a))
	const gaps = Arr.map(times.slice(1), (t, i) => Num.subtract(times[i] ?? t, t)).sort((a, b) =>
		Num.subtract(a, b),
	)
	const medianGapMs =
		gaps.length === 0 ? null : (gaps[Math.floor(Num.divideUnsafe(gaps.length, 2))] ?? null)
	const gapBefore = (index: number): number | null => {
		if (index === 0 || medianGapMs == null || medianGapMs <= 0) return null
		const prev =
			Option.getOrUndefined(DateTime.make(filtered[Num.decrement(index)]?.timestamp ?? ""))
				?.epochMilliseconds ?? Number.NaN
		const current =
			Option.getOrUndefined(DateTime.make(filtered[index]?.timestamp ?? ""))?.epochMilliseconds ??
			Number.NaN
		if (!Number.isFinite(prev) || !Number.isFinite(current)) return null
		const missing = Num.decrement(
			Num.round(Num.divideUnsafe(Num.subtract(prev, current), medianGapMs), 0),
		)
		return missing >= 1 ? missing : null
	}
	const nextCursor =
		model.cursorOverride === null ? (inputs.page?.nextCursor ?? null) : model.cursorOverride.cursor
	const isGrouped = (rule.groupBy?.length ?? 0) > 0
	const statusTotal = {
		all: totals.total,
		breached: totals.breached,
		healthy: totals.healthy,
		skipped: totals.skipped,
		error: totals.errored,
	}[model.checkStatusFilter]
	const statusName =
		model.checkStatusFilter === "all" ? "" : `${Str.toLowerCase(LABEL[model.checkStatusFilter])} `
	const emptyLabel =
		bucket !== null
			? model.isBucketLoading
				? "Loading…"
				: `No ${statusName}checks in this bucket`
			: model.isLoadingMoreChecks && statusTotal > 0
				? "Loading…"
				: statusTotal > 0 && nextCursor !== null
					? `No ${statusName}checks loaded yet`
					: `No ${statusName}checks in this window`
	const filterOptions: ReadonlyArray<{ value: CheckStatusFilter; label: string }> = [
		{ value: "all", label: "All" },
		{ value: "breached", label: "Breached" },
		{ value: "healthy", label: "Healthy" },
		{ value: "skipped", label: "Skipped" },
		...(totals.errored > 0 ? [{ value: "error" as const, label: "Failed" }] : []),
	]
	return h.div.class("space-y-4").children(
		SectionHeading(h, { title: "Checks" }),
		StatRail(h, { columns: totals.errored > 0 ? 5 : 4 }).children(
			StatRailItem(h, { size: "sm", eyebrow: "Total checks", value: String(totals.total) }),
			StatRailItem(h, {
				size: "sm",
				eyebrow: "Breached",
				value: String(totals.breached),
				tone: totals.breached > 0 ? "crit" : "neutral",
			}),
			StatRailItem(h, { size: "sm", eyebrow: "Healthy", value: String(totals.healthy), tone: "ok" }),
			totals.errored > 0 &&
				StatRailItem(h, {
					size: "sm",
					eyebrow: "Failed",
					value: String(totals.errored),
					tone: "crit",
				}),
			StatRailItem(h, { size: "sm", eyebrow: "Transitions", value: String(totals.transitions) }),
		),
		h.div.class("space-y-3").children(
			HStack(h, {
				align: "end",
				justify: "between",
				wrap: true,
				className: "gap-x-4 gap-y-2",
			}).children(
				h.div.class("space-y-1").children(
					HStack(h, { gap: "2", wrap: true }).children(
						Heading(h, { level: 3, variant: "section" }).children("All checks"),
						bucket != null &&
							Badge(h, { variant: "secondary", mono: true, className: "gap-1.5" }).children(
								formatBucketRange(bucket, timeZone),
								IconButton(
									h,
									{
										size: "icon-2xs",
										label: "Clear bucket filter",
										hasTooltip: false,
										tone: "muted",
									},
									[Icon(h, "XmarkIcon")],
								).on("click", Msg.ClickedClearBucket()),
							),
					),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						bucket != null
							? model.isBucketLoading
								? "Loading this bucket's evaluations…"
								: `${countLabel(model.bucketChecks.length, "evaluation")} in this bucket, nothing hidden.`
							: model.checkStatusFilter !== "all"
								? model.isLoadingMoreChecks && filtered.length === 0 && statusTotal > 0
									? `Loading ${statusName}checks…`
									: statusTotal > filtered.length
										? `Showing the latest ${filtered.length} of ${statusTotal} ${statusName}in this window.`
										: `${statusTotal === 0 ? "None" : `All ${statusTotal}`} ${statusName}in this window.`
								: totals.total > loadedChecks.length
									? `Showing the latest ${loadedChecks.length} of ${totals.total} in this window; the rail above covers all of them.`
									: `All ${countLabel(totals.total, "evaluation")} in this window.`,
					),
				),
				SegmentedSelect(h, {
					options: filterOptions,
					value: model.checkStatusFilter,
					onChange: (filter) => Msg.ClickedCheckStatusFilter({ filter }),
					size: "sm",
					ariaLabel: "Filter checks",
				}),
			),
			Table(h).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, ["Time"], "w-44"),
						TableHead(h, ["Status"], "w-28"),
						TableHead(h, ["Value / threshold"]),
						TableHead(h, ["Samples"], "w-24"),
						isGrouped && TableHead(h, ["Group"], "w-40"),
						TableHead(h, ["Incident"], "w-36"),
					),
				),
				TableBody(h).children(
					filtered.length === 0 &&
						TableRow(h, "hover:bg-transparent active:bg-transparent").children(
							TableCell(h, "py-8 text-center text-muted-foreground")
								.attr("colspan", isGrouped ? "6" : "5")
								.children(emptyLabel),
						),
					Arr.flatMap(filtered, (check, rowIndex) => {
						const skipped = gapBefore(rowIndex)
						return [
							skipped != null &&
								TableRow(h, "hover:bg-transparent active:bg-transparent").children(
									TableCell(h, "bg-surface-sunken py-1.5 text-2xs text-muted-foreground")
										.attr("colspan", isGrouped ? "6" : "5")
										.children(
											countLabel(skipped, "evaluation"),
											model.checkStatusFilter === "all"
												? " not recorded"
												: " hidden by the status filter",
										),
								),
							CheckRow(h, rule, check, isGrouped, timeZone, model.nowMs),
						]
					}),
				),
			),
			bucket == null &&
				nextCursor !== null &&
				HStack(h, { gap: "4", justify: "between" }).children(
					Typography(h, { size: "2xs", tone: "muted" }).children(
						String(filtered.length),
						" of ",
						String(statusTotal),
						" loaded",
					),
					Button(h, { variant: "outline", size: "sm", isLoading: model.isLoadingMoreChecks }, [
						"Load 100 more",
					]).on("click", Msg.ClickedLoadMoreChecks()),
				),
		),
	)
}
