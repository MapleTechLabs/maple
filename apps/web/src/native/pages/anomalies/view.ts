// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The anomaly page's view: the header's title and actions, the evidence, the linked issue and the rail. */
import type { AiCardGate } from "@maple/domain/billing"
import type { AnomalyIncidentDocument } from "@maple/domain/http"
import type { V2AnomalyIncidentTimeseries, V2ErrorIssue } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatNumber, pluralize } from "@maple/ui/lib/format"
import { shortIssueId } from "@maple/ui/lib/ids"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	deviation,
	formatSignalValue,
	isStaleOpenIncident,
	RESOLVE_REASON_LABEL,
	SIGNAL_LABEL,
} from "@maple/web-data/anomalies/format"
import type * as Chart from "@maple/views/charts/chart"
import type { ChartRuntime, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import type { LoadFailure } from "@maple/views/data/load-failure"
import {
	META_CHIP_CLASS,
	SEVERITY_TONE,
	severityToneFor,
	TRIAGE_STATUS_CHIP,
} from "@maple/views/lib/anomaly-display"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { errorIssueFromV2 } from "../../../data/error-issues"
import { WORKFLOW_LABEL } from "../../../page/kit/issue-workflow"
import { AppRoute, hrefOf } from "../../../route"
import { AiCardAction } from "../../kit/AiCardGate"
import { AnomalyFingerprintRow, AnomalySignalChart, AnomalySummary } from "../../kit/AnomalyEvidence"
import { DetailTitle } from "../../kit/DetailHeader"
import { GatedControl } from "../../kit/GatedControl"
import { ActorAvatar } from "../../kit/IssueActor"
import { RelativeTime } from "../../kit/RelativeTime"
import { AnomalyMessage } from "./messages"

type H = Html.H<AnomalyMessage>
type Grants = ReadonlyArray<Policy.Permission>

/** What the loaded page reads beside the incident. */
export type Loaded = Readonly<{
	incident: AnomalyIncidentDocument
	grants: Grants
	isBusy: boolean
	busy: "resolve" | "link" | "unlink" | "investigate" | null
	nowMs: number
	timeZone: string
}>

const RESPOND: Policy.Permission = "incidents:respond"

/** A control behind `permission`, drawn locked with who can use it. */
const Gated = (
	h: H,
	grants: Grants,
	permission: Policy.Permission,
	control: (isLocked: boolean) => View.Content<AnomalyMessage>,
	className?: string,
) => GatedControl(h, { grants }, permission, control, className === undefined ? {} : { className })

/** The detail header's title side: the signal and service under the "Anomaly" eyebrow. */
export const AnomalyTitle = (h: H, incident: AnomalyIncidentDocument): View.Content<AnomalyMessage> =>
	DetailTitle(h, {
		kind: ["Anomaly"],
		title: [
			SIGNAL_LABEL[incident.signalType],
			Typography(h, { tone: "subtle" }).children(" · "),
			incident.serviceName,
		],
		titleText: `${SIGNAL_LABEL[incident.signalType]} · ${incident.serviceName}`,
	})

export const HeaderActions = (
	h: H,
	page: Loaded,
	aiCardGate: AiCardGate | null,
): View.Content<AnomalyMessage> => {
	const { incident, nowMs, timeZone } = page
	const isOpen = incident.status === "open"
	const isStale = isStaleOpenIncident(incident, nowMs)
	const tone = severityToneFor(incident)
	return HStack(h, { gap: "2" }).children(
		Badge(h, {
			variant: "outline",
			className: isStale ? SEVERITY_TONE.resolved.badge : tone.badge,
		}).children(
			isOpen && !isStale
				? HStack(h, { gap: "1.5", as: "span" }).children(
						StatusDot(h, { tone: tone.tone }),
						incident.severity,
					)
				: isStale
					? [
							"Stale · last seen ",
							RelativeTime(h, { value: incident.lastTriggeredAt, nowMs, timeZone }),
						]
					: incident.resolveReason !== null
						? RESOLVE_REASON_LABEL[incident.resolveReason]
						: "Resolved",
		),
		// The permission denial wins: the card link only takes a start button the viewer could use.
		Gated(h, page.grants, "investigations:run", (isLocked) =>
			aiCardGate !== null && !isLocked
				? AiCardAction(h, aiCardGate)
				: Button(
						h,
						{
							size: "sm",
							variant: "outline",
							isDisabled: isLocked || page.isBusy,
							isLoading: page.busy === "investigate",
						},
						[Icon(h, "PulseIcon"), "Open investigation"],
					).on("click", AnomalyMessage.ClickedInvestigate()),
		),
		isOpen &&
			Gated(h, page.grants, RESPOND, (isLocked) =>
				Button(h, { size: "sm", variant: "outline", isDisabled: isLocked || page.isBusy }, [
					"Resolve",
				]).on("click", AnomalyMessage.ClickedResolve()),
			),
	)
}

const IN_FLIGHT_SOFT = "bg-severity-debug-a2 text-severity-debug"
const WORKFLOW_TONE = {
	triage: TONE_SOFT.warn,
	regressed: TONE_SOFT.crit,
	todo: TONE_SOFT.neutral,
	in_progress: IN_FLIGHT_SOFT,
	in_review: IN_FLIGHT_SOFT,
	verifying: IN_FLIGHT_SOFT,
	done: TONE_SOFT.done,
	cancelled: TONE_SOFT.neutral,
	wontfix: TONE_SOFT.neutral,
} as const

type IssueId = NonNullable<AnomalyIncidentDocument["errorIssueId"]>

const CardActions = (h: H, issueId: IssueId, page: Loaded) =>
	HStack(h, { gap: "1.5", className: "shrink-0" }).children(
		LinkButton(
			h,
			{ size: "sm", variant: "outline", href: hrefOf(AppRoute.ErrorIssue({ issueId, search: {} })) },
			["Open issue", Icon(h, "ArrowRightIcon")],
		),
		Gated(h, page.grants, RESPOND, (isLocked) =>
			IconButton(h, { label: "Link a different issue", isDisabled: isLocked || page.isBusy }, [
				Icon(h, "LinkIcon"),
			]).on("click", AnomalyMessage.ClickedLinkIssue()),
		),
		Gated(h, page.grants, RESPOND, (isLocked) =>
			IconButton(h, { label: "Unlink issue", isDisabled: isLocked || page.isBusy }, [
				Icon(h, "XmarkIcon"),
			]).on("click", AnomalyMessage.ClickedUnlink()),
		),
	)

const FailedIssue = (h: H, id: IssueId, page: Loaded) =>
	HStack(h, { gap: "3", justify: "between" }).children(
		Typography(h, { tone: "muted", as: "p" }).children(
			"Linked to issue",
			" ",
			h.code.class(typographyClass({ size: "xs", mono: true })).children(shortIssueId(id)),
			". Couldn't load its details.",
		),
		CardActions(h, id, page),
	)

const LoadedIssue = (h: H, wire: V2ErrorIssue, page: Loaded) => {
	const issue = errorIssueFromV2(wire)
	const actor = issue.leaseHolder ?? issue.assignedActor
	return HStack(h, { gap: "3", align: "start", justify: "between", wrap: true }).children(
		h.div.class("min-w-0 space-y-2").children(
			HStack(h, { gap: "2", wrap: true }).children(
				Badge(h, { variant: "outline", className: WORKFLOW_TONE[issue.workflowState] }).children(
					WORKFLOW_LABEL[issue.workflowState],
				),
				h.code
					.class(typographyClass({ size: "xs", tone: "muted", mono: true }))
					.children(shortIssueId(issue.id)),
				Badge(h, {
					variant: "meta",
					pill: true,
					size: "sm",
					weight: "normal",
					className: META_CHIP_CLASS,
				}).children(
					ServiceLabel(h, {
						serviceName: issue.serviceName,
						dot: "sm",
						className: "max-w-[140px]",
					}),
				),
			),
			Typography(h, {
				tone: "foreground",
				weight: "medium",
				truncate: true,
				as: "p",
				className: "min-w-0",
			}).children(
				issue.exceptionType || "Unknown error",
				issue.exceptionMessage !== "" &&
					h.span.class("ml-2 font-normal text-muted-foreground").children(issue.exceptionMessage),
			),
			HStack(h, { gap: "3", className: typographyClass({ size: "xs", tone: "muted" }) }).children(
				Typography(h, { numeric: true }).children(
					formatNumber(issue.occurrenceCount),
					" ",
					pluralize(issue.occurrenceCount, "event"),
				),
				HStack(h, { gap: "1.5", as: "span" }).children(
					actor === null ? "Unclaimed" : ActorAvatar(h, actor),
				),
			),
		),
		CardActions(h, issue.id, page),
	)
}

/** The linked issue's card, or the dashed "not linked" box with Link issue. */
const LinkedIssueCard = (
	h: H,
	page: Loaded,
	linkedIssue: AsyncResult.AsyncResult<V2ErrorIssue, LoadFailure>,
) => {
	const { incident } = page
	const issueId = incident.errorIssueId
	const canRespond = Policy.can(page.grants, RESPOND)
	if (issueId === null)
		return h.div.class("rounded-md border border-dashed border-border-subtle p-4").children(
			HStack(h, { gap: "3", justify: "between", wrap: true }).children(
				h.div.class("space-y-1").children(
					Typography(h, { size: "sm", tone: "foreground", as: "p" }).children(
						"Not linked to an issue",
					),
					// The second line is an instruction, so it is left off for who cannot link.
					(incident.signalType === "error_spike" || canRespond) &&
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							incident.signalType === "error_spike"
								? "This frequency increase is fingerprint-scoped, so an issue with this fingerprint may already exist for the service."
								: "Escalate this anomaly by linking it to an existing error issue.",
						),
					incident.fingerprintHash !== null &&
						InlineCode(h, {
							size: "2xs",
							tone: "muted",
							className: "inline-block px-1.5 py-0.5",
						}).children("fingerprint ", incident.fingerprintHash),
				),
				Gated(h, page.grants, RESPOND, (isLocked) =>
					Button(h, { size: "sm", variant: "outline", isDisabled: isLocked || page.isBusy }, [
						Icon(h, "LinkIcon"),
						"Link issue",
					]).on("click", AnomalyMessage.ClickedLinkIssue()),
				),
			),
		)
	const content = AsyncResult.isSuccess(linkedIssue)
		? LoadedIssue(h, linkedIssue.value, page)
		: AsyncResult.isFailure(linkedIssue)
			? FailedIssue(h, issueId, page)
			: Skeleton(h, { className: "h-12 w-full" })
	return Panel(h, { padded: true }).children(Typography(h, { size: "sm", as: "div" }).children(content))
}

export type ChartInputs = Readonly<{
	chart: Chart.Model
	timeseries: AsyncResult.AsyncResult<V2AnomalyIncidentTimeseries, LoadFailure>
	colors: ThemeColors | null
	chartRuntime: ChartRuntime
}>

/** The summary and signal chart, then the linked issue. */
export const Body = (
	h: H,
	page: Loaded,
	chart: ChartInputs,
	linkedIssue: AsyncResult.AsyncResult<V2ErrorIssue, LoadFailure>,
): View.Content<AnomalyMessage> =>
	h.div.class("space-y-8").children(
		h.section.class("space-y-4").children(
			AnomalySummary(h, page.incident, page.nowMs, page.timeZone),
			AnomalySignalChart(h, {
				chartId: "anomaly-signal",
				model: chart.chart,
				onMessage: (message) => AnomalyMessage.GotChartMessage({ message }),
				timeseries: chart.timeseries,
				incident: page.incident,
				colors: chart.colors,
				chartRuntime: chart.chartRuntime,
				timeZone: page.timeZone,
			}),
		),
		h.section
			.attr("aria-labelledby", "linked-issue-heading")
			.children(
				Eyebrow(h, { as: "h2", className: "mb-3 block" }, ["Linked issue"]).attr(
					"id",
					"linked-issue-heading",
				),
				LinkedIssueCard(h, page, linkedIssue),
			),
	)

const Row = (h: H, label: string, children: View.Children<AnomalyMessage, never>, title?: string) =>
	DetailRailRow(h, { label, title }).children(children)

const Figure = (h: H, value: string, className: string) =>
	h.span.class(cn(typographyClass({ size: "sm", numeric: true }), className)).children(value)

/** Resolve the anomaly, and link it to an error issue or take the link away. */
const ActionsGroup = (h: H, page: Loaded) => {
	const { incident } = page
	const action = (onClick: AnomalyMessage, children: View.Children<AnomalyMessage, never>) =>
		Gated(
			h,
			page.grants,
			RESPOND,
			(isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: "outline",
						className: "w-full",
						isDisabled: isLocked || page.isBusy,
					},
					children,
				).on("click", onClick),
			"w-full",
		)
	return DetailRailGroup(h, "Actions").children(
		incident.status === "open" && action(AnomalyMessage.ClickedResolve(), ["Resolve anomaly"]),
		incident.errorIssueId === null
			? action(AnomalyMessage.ClickedLinkIssue(), [Icon(h, "LinkIcon"), "Link issue"])
			: action(AnomalyMessage.ClickedUnlink(), ["Unlink ", shortIssueId(incident.errorIssueId)]),
	)
}

const MonoValue = (h: H, value: string) =>
	h.code.class("block max-w-full truncate font-mono text-xs text-muted-foreground").children(value)

export const Sidebar = (h: H, page: Loaded): View.Content<AnomalyMessage> => {
	const { incident, nowMs, timeZone } = page
	const isOpen = incident.status === "open"
	const isStale = isStaleOpenIncident(incident, nowMs)
	const tone = severityToneFor(incident)
	const dev = deviation(incident)
	const triageChip = TRIAGE_STATUS_CHIP[incident.triageStatus]
	const fmt = (value: number) => formatSignalValue(incident.signalType, value)
	const live = isOpen && !isStale
	const time = (value: string, className?: string) => RelativeTime(h, { value, nowMs, timeZone, className })
	return VStack(h, {}).children(
		ActionsGroup(h, page),
		DetailRailGroup(h, "Details").children(
			Row(h, "State", [
				h.span.class("text-right text-sm text-foreground").children(
					isStale
						? [
								"stale · ",
								RelativeTime(h, {
									value: incident.lastTriggeredAt,
									nowMs,
									timeZone,
									prefix: "last seen",
								}),
							]
						: isOpen
							? "open"
							: "resolved",
				),
			]),
			Row(h, "Signal", [
				Typography(h, { size: "sm", tone: "foreground" }).children(SIGNAL_LABEL[incident.signalType]),
			]),
			Row(h, "Severity", [
				h.span
					.class(
						cn(
							typographyClass({ size: "sm", weight: "medium" }),
							live ? tone.text : "text-muted-foreground",
						),
					)
					.children(incident.severity),
			]),
			Row(
				h,
				"Service",
				[
					ServiceLabel(h, {
						serviceName: incident.serviceName,
						dot: "sm",
						size: "sm",
						tone: "foreground",
					}),
				],
				incident.serviceName,
			),
			Row(h, "Environment", [
				Typography(h, { size: "sm", tone: "foreground" }).children(
					incident.deploymentEnv || EMPTY_VALUE,
				),
			]),
			Row(h, "Detector", [MonoValue(h, incident.detectorKey)], incident.detectorKey),
			incident.fingerprintHash !== null &&
				Row(h, "Fingerprint", [MonoValue(h, incident.fingerprintHash)], incident.fingerprintHash),
		),
		DetailRailGroup(h, "Values").children(
			Row(h, "Observed", [
				Figure(h, fmt(incident.lastObservedValue), live ? tone.text : "text-foreground"),
			]),
			Row(h, "At open", [Figure(h, fmt(incident.openedValue), "text-muted-foreground")]),
			Row(h, "Baseline", [Figure(h, fmt(incident.baselineMedian), "text-muted-foreground")]),
			Row(h, "Threshold", [Figure(h, fmt(incident.thresholdValue), "text-muted-foreground")]),
			Row(h, "Deviation", [Figure(h, dev.label, live ? tone.text : "text-foreground")]),
			Row(h, "Samples", [Figure(h, formatNumber(incident.lastSampleCount), "text-muted-foreground")]),
		),
		incident.fingerprints.length > 1 &&
			DetailRailGroup(h, `Grouped errors · ${incident.fingerprints.length}`).children(
				Arr.map(incident.fingerprints, (fingerprint) =>
					AnomalyFingerprintRow(h, incident, fingerprint),
				),
			),
		DetailRailGroup(h, "Timing").children(
			Row(h, "First triggered", [
				time(incident.firstTriggeredAt, "text-right text-sm tabular-nums text-foreground"),
			]),
			incident.reopenCount > 0 &&
				incident.lastReopenedAt !== null &&
				Row(h, "Reopened", [
					h.span
						.class("text-right text-sm tabular-nums text-muted-foreground")
						.children(
							time(incident.lastReopenedAt),
							incident.reopenCount > 1 && ` (×${incident.reopenCount})`,
						),
				]),
			Row(h, "Last triggered", [
				time(incident.lastTriggeredAt, "text-right text-sm tabular-nums text-foreground"),
			]),
			incident.resolvedAt !== null &&
				Row(h, "Resolved", [
					time(incident.resolvedAt, "text-right text-sm tabular-nums text-muted-foreground"),
				]),
			incident.resolveReason !== null &&
				Row(h, "Reason", [
					h.span
						.class("text-right text-sm text-muted-foreground")
						.children(RESOLVE_REASON_LABEL[incident.resolveReason]),
				]),
		),
		DetailRailGroup(h, "Triage").children(
			triageChip === null
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"No AI triage has run for this incident",
					)
				: Badge(h, {
						pill: true,
						size: "sm",
						variant: triageChip.variant,
						className: cn(META_CHIP_CLASS, "w-fit"),
					}).children(triageChip.label),
		),
	)
}

export const resolveDescription = (incident: AnomalyIncidentDocument): string =>
	`The incident is marked resolved manually${
		Arr.filter(incident.fingerprints, (f) => f.resolvedAt === null).length > 1
			? ", including every error fingerprint grouped into it"
			: ""
	}. If the signal keeps deviating, the detector waits out a one-hour cooldown before re-opening it.`
