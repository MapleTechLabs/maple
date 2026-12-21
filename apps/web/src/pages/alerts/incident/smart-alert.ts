/** A Maple AI Alerts incident's evidence section: AI diagnosis, baseline comparison, and decision log. */
import type { V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatDuration, formatNumber, formatPercent } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { smartAlertsHref } from "../model/smart/data"
import {
	DECISION_BADGE,
	decisionKey,
	decisionLabel,
	evidenceText,
	reasonText,
} from "../model/smart/decisions"

export type SmartAlertEvidenceInputs = Readonly<{
	serviceName: string | null
	decisions: AsyncResult.AsyncResult<ReadonlyArray<V2SmartAlertsShadowDecision>, LoadFailure>
	timeZone: string
}>

type Evidence = NonNullable<V2SmartAlertsShadowDecision["evidence"]>

const formatEvidenceValue = (unit: Evidence["unit"], value: number): string => {
	switch (unit) {
		case "ms":
			return formatDuration(value)
		case "ratio":
			return formatPercent(value)
		case "per_minute":
			return `${formatNumber(value)}/min`
		case "count":
			return formatNumber(value)
	}
}

const multiplierOf = (evidence: Evidence): string | null =>
	evidence.baseline !== undefined && evidence.baseline > 0
		? `${Num.round(Num.divideUnsafe(evidence.value, evidence.baseline), 1)}x`
		: null

const signalPillsOf = (reason: string): ReadonlyArray<string> => {
	const text = reasonText(reason)
	if (text === "") return []
	return Arr.filter(
		Arr.map(Str.split(text, ","), (part) => Str.capitalize(Str.trim(part))),
		(part) => part !== "",
	)
}

const LeadEvidence = <M>(h: Html.H<M>, decision: V2SmartAlertsShadowDecision) => {
	const evidence = decision.evidence
	const mult = evidence ? multiplierOf(evidence) : null
	const signals = signalPillsOf(decision.reason)
	const isPage = decision.decision === "page" || decision.decision === "update"

	return h.div
		.class("relative overflow-hidden rounded-xl border border-primary-a4 bg-card")
		.children(
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					"pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-primary/70 via-primary/30 to-transparent",
				),
			VStack(h, { gap: "4", className: "p-4 sm:p-5" }).children(
				HStack(h, { gap: "2.5", align: "center", justify: "between", wrap: true }).children(
					HStack(h, { gap: "2", align: "center", wrap: true }).children(
						HStack(h, {
							align: "center",
							justify: "center",
							as: "span",
							className:
								"size-6 shrink-0 rounded-md border border-primary-a4 bg-primary-a2 text-primary",
						}).children(Icon(h, "MagicShieldIcon", { size: 15 })),
						Badge(h, { variant: DECISION_BADGE[decision.decision], size: "sm" }).children(
							decisionLabel(decision),
						),
						Typography(h, { size: "sm", weight: "semibold" }).children(
							reasonText(decision.reason) || "Abnormal service behavior detected",
						),
					),
					signals.length > 0 &&
						HStack(h, { gap: "1.5", align: "center", wrap: true }).children(
							Arr.map(signals, (signal) =>
								Badge(h, { variant: "outline", size: "sm" }).key(signal).children(signal),
							),
						),
				),
				evidence !== undefined &&
					h.div
						.class(
							"grid grid-cols-2 gap-4 border-t border-border-subtle pt-4 sm:grid-cols-4",
						)
						.children(
							StatFigure(h, {
								label: `Observed ${evidence.metric}`,
								value: formatEvidenceValue(evidence.unit, evidence.value),
								size: "md",
								mono: true,
								valueClassName: isPage ? "text-severity-error" : "text-severity-warn",
								caption:
									evidence.window_minutes !== undefined
										? `${evidence.window_minutes}m window`
										: undefined,
							}),
							evidence.baseline !== undefined &&
								StatFigure(h, {
									label: "Learned baseline",
									value: formatEvidenceValue(evidence.unit, evidence.baseline),
									size: "md",
									mono: true,
									caption: "Normal service behavior",
								}),
							mult !== null &&
								StatFigure(h, {
									label: "Deviation",
									value: mult,
									unit: "baseline",
									size: "md",
									mono: true,
									valueClassName: isPage ? "text-severity-error" : "text-severity-warn",
									caption:
										evidence.sample_count !== undefined
											? `${formatNumber(evidence.sample_count)} samples`
											: undefined,
								}),
							evidence.target !== undefined &&
								VStack(h, { gap: "1", className: "min-w-0" }).children(
									Eyebrow(h, { as: "span" }, ["Top impacted route"]),
									Typography(h, {
										size: "sm",
										weight: "medium",
										mono: true,
										truncate: true,
									})
										.attr("title", evidence.target)
										.children(evidence.target),
									evidence.sample_count !== undefined &&
										Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
											`${formatNumber(evidence.sample_count)} requests scored`,
										),
								),
						),
			),
		)
}

const DecisionsList = <M>(
	h: Html.H<M>,
	decisions: ReadonlyArray<V2SmartAlertsShadowDecision>,
	timeZone: string,
) =>
	BorderedBox(h, { overflow: "hidden" }).children(
		Table(h, { ariaLabel: "Maple AI Alerts decisions for this incident" }).children(
			TableHeader(h).children(
				TableRow(h).children(TableHead(h, ["Time"]), TableHead(h, ["Decision"]), TableHead(h, ["Detail"])),
			),
			TableBody(h).children(
				Arr.map(decisions, (decision) => {
					const reason = reasonText(decision.reason)
					const detail = decision.evidence ? evidenceText(decision.evidence) : null
					return TableRow(h)
						.key(decisionKey(decision))
						.children(
							TableCell(h).children(
								Typography(h, { size: "xs", tone: "muted" }).children(
									Timestamp(h, { value: decision.minute, timeZone }),
								),
							),
							TableCell(h).children(
								Badge(h, { variant: DECISION_BADGE[decision.decision], size: "sm" }).children(
									decisionLabel(decision),
								),
							),
							TableCell(h).children(
								Typography(h, { size: "xs", tone: reason ? "foreground" : "faint", as: "div" }).children(
									reason || EMPTY_VALUE,
								),
								detail !== null &&
									Typography(h, { size: "xs", tone: "muted", mono: true, as: "div" }).children(detail),
							),
						)
				}),
			),
		),
	)

const ActionBar = <M>(h: Html.H<M>, serviceName: string | null) =>
	HStack(h, { gap: "2", wrap: true }).children(
		serviceName !== null &&
			LinkButton(
				h,
				{
					size: "sm",
					variant: "outline",
					href: hrefOf(AppRoute.Service({ serviceName, search: {} })),
				},
				["Open service", Icon(h, "ArrowRightIcon")],
			),
		LinkButton(h, { size: "sm", variant: "outline", href: smartAlertsHref() }, [
			"Maple AI Alerts settings & log",
			Icon(h, "ArrowRightIcon"),
		]),
	)

const Loaded = <M>(
	h: Html.H<M>,
	inputs: SmartAlertEvidenceInputs,
	decisions: ReadonlyArray<V2SmartAlertsShadowDecision>,
) => {
	const lead = Option.getOrNull(
		Arr.findFirst(decisions, (d) => d.decision === "page" || d.decision === "warn").pipe(
			Option.orElse(() => Arr.head(decisions)),
		),
	)
	return h.div.class("space-y-4").children(
		lead !== null
			? LeadEvidence(h, lead)
			: BorderedBox(h, { overflow: "hidden", className: "p-4" }).children(
					Typography(h, { size: "sm", tone: "muted" }).children(
						"No recent Maple AI Alerts decisions were recorded in this window.",
					),
				),
		decisions.length > 0 && DecisionsList(h, decisions, inputs.timeZone),
		ActionBar(h, inputs.serviceName),
	)
}

/**
 * The main evidence section on a Maple AI Alerts incident page: replaces the threshold chart with
 * the AI baseline comparison and scored decision trail for the affected service.
 */
export const SmartAlertEvidenceSection = <M>(
	h: Html.H<M>,
	heading: string,
	inputs: SmartAlertEvidenceInputs,
) =>
	VStack(h, { gap: "3", as: "section" }).children(
		Eyebrow(h, { as: "h2" }, [
			inputs.serviceName ? `Maple AI diagnosis · ${inputs.serviceName}` : heading,
		]),
		AsyncResult.match(inputs.decisions, {
			onInitial: () =>
				VStack(h, { gap: "3" }).children(
					Skeleton(h, { className: "h-28 w-full rounded-xl" }),
					Skeleton(h, { className: "h-32 w-full rounded-md" }),
				),
			onFailure: () =>
				VStack(h, { gap: "3" }).children(
					BorderedBox(h, { overflow: "hidden", className: "p-4" }).children(
						Typography(h, { size: "sm", tone: "muted" }).children(
							"Couldn't load Maple AI Alerts decisions for this incident.",
						),
					),
					ActionBar(h, inputs.serviceName),
				),
			onSuccess: ({ value }) => Loaded(h, inputs, value),
		}),
	)
