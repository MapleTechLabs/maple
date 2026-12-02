// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AnomalyIncidentDocument, ErrorIssueId } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { shortIssueId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { Badge, BadgeLink } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import {
	META_CHIP_CLASS,
	SEVERITY_TONE,
	severityToneFor,
	SIGNAL_ICON_NAME,
	TRIAGE_STATUS_CHIP,
} from "@maple/views/lib/anomaly-display"
import {
	deviation,
	formatSignalValue,
	isStaleOpenIncident,
	SIGNAL_LABEL,
} from "@maple/web-data/anomalies/format"
import { Array as Arr } from "effect"
import { anomalyHref } from "../../page/kit/anomaly-row"
import { AppRoute, hrefOf } from "../../route"
import { RelativeTime } from "./RelativeTime"

// One anomaly as a list row (Effect UI), as `page/kit/anomaly-row`.

export type AnomalyRowOptions<M> = Readonly<{
	incident: AnomalyIncidentDocument
	nowMs: number
	timeZone: string
	isFocused?: boolean
	onHover?: M
	variant?: "default" | "compact"
}>

/** The linked issue as a badge link. */
const LinkedIssueChip = <M>(h: Html.H<M>, issueId: ErrorIssueId) =>
	BadgeLink(h, {
		variant: "meta",
		pill: true,
		size: "sm",
		mono: false,
		weight: "normal",
		className: cn(
			META_CHIP_CLASS,
			"z-10 hidden gap-1 sm:inline-flex hover:border-border active:border-border hover:text-foreground active:text-foreground",
		),
		href: hrefOf(AppRoute.ErrorIssue({ issueId, search: {} })),
	})
		.attr("title", "Open linked issue")
		.children(Icon(h, "LinkIcon", { size: 12 }), shortIssueId(issueId))

export const AnomalyRow = <M>(h: Html.H<M>, options: AnomalyRowOptions<M>) => {
	const { incident } = options
	const isOpen = incident.status === "open"
	const isStale = isStaleOpenIncident(incident, options.nowMs)
	const isLive = isOpen && !isStale
	const tone = severityToneFor(incident)
	const displayTone = isStale ? SEVERITY_TONE.resolved : tone
	const dev = deviation(incident)
	const triageChip = TRIAGE_STATUS_CHIP[incident.triageStatus]
	const isCompact = options.variant === "compact"
	const activeFingerprints = Arr.filter(incident.fingerprints, (f) => f.resolvedAt === null).length
	const label = SIGNAL_LABEL[incident.signalType]
	const meta = (className: string, title: string | null, children: View.Children<M, never>) =>
		Badge(h, {
			variant: "meta",
			pill: true,
			size: "sm",
			weight: "normal",
			className: cn(META_CHIP_CLASS, className),
		})
			.attr("title", title ?? undefined)
			.children(children)
	return h.div
		.attrs({
			"data-incident-id": incident.id,
			"data-focused": options.isFocused === true ? "true" : undefined,
			class: cn(
				"group/row relative flex h-9 items-center gap-2 pr-3 pl-3 text-sm",
				"hover:bg-surface-sunken active:bg-surface-sunken",
				"data-focused:bg-surface-sunken",
			),
		})
		.on("mouseenter", options.onHover)
		.children(
			h.a.attrs({
				href: anomalyHref(incident.id),
				"aria-label": `${isLive ? "Open" : "Inspect"} ${isStale ? "stale " : ""}${label} anomaly on ${incident.serviceName}`,
				class: "absolute inset-0 focus-visible:outline-none",
				tabindex: "-1",
			}),
			h.span.attrs({
				"aria-hidden": "true",
				class: cn("absolute inset-y-0 left-0 w-px", displayTone.accent),
			}),
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "relative z-10 w-3 shrink-0",
			}).children(
				isLive
					? StatusDot(h, { tone: tone.tone }).attr("title", `Open · ${incident.severity}`)
					: StatusDot(h, { tone: "neutral" }).attr(
							"title",
							isStale ? "Stale detector state" : "Resolved",
						),
			),
			HStack(h, {
				gap: "1.5",
				align: "center",
				shrink: true,
				grow: true,
				as: "span",
				className: "relative z-10 font-medium text-foreground sm:w-32 sm:flex-none",
			}).children(
				Icon(h, SIGNAL_ICON_NAME[incident.signalType], {
					size: 14,
					className: "shrink-0 text-muted-foreground",
				}),
				Typography(h, { truncate: true }).children(label),
			),
			h.span
				.attrs({
					class: cn(
						"relative z-10 w-28 shrink-0 whitespace-nowrap text-right text-xs tabular-nums",
						isLive ? tone.text : "text-muted-foreground",
					),
					title: `Observed ${formatSignalValue(incident.signalType, incident.lastObservedValue)} vs baseline ${formatSignalValue(incident.signalType, incident.baselineMedian)}`,
				})
				.children(dev.label),
			h.span
				.class(
					"relative z-10 hidden w-44 shrink-0 text-right text-xs tabular-nums text-muted-foreground lg:inline-block",
				)
				.children(
					formatSignalValue(incident.signalType, incident.lastObservedValue),
					Typography(h, { tone: "faint" }).children(" ← "),
					formatSignalValue(incident.signalType, incident.baselineMedian),
				),
			!isCompact &&
				meta("z-10 hidden min-w-0 shrink md:inline-flex", incident.serviceName, [
					ServiceLabel(h, {
						serviceName: incident.serviceName,
						dot: "sm",
						className: "max-w-[140px]",
					}),
				]),
			h.span
				.class("relative z-10 hidden shrink-0 text-xs text-muted-foreground xl:inline-block")
				.children(incident.deploymentEnv || EMPTY_VALUE),
			h.span.class("relative z-0 hidden min-w-0 flex-1 sm:block"),
			activeFingerprints > 1 &&
				meta(
					"z-10 hidden sm:inline-flex",
					`${activeFingerprints} error fingerprints grouped into this incident`,
					[String(activeFingerprints), " errors"],
				),
			incident.reopenCount > 0 &&
				meta("z-10 hidden sm:inline-flex", "This anomaly re-breached and reopened after resolving", [
					"reopened",
					incident.reopenCount > 1 ? ` ×${incident.reopenCount}` : null,
				]),
			triageChip !== null &&
				Badge(h, {
					pill: true,
					size: "sm",
					variant: triageChip.variant,
					className: cn(META_CHIP_CLASS, "z-10 hidden sm:inline-flex"),
				}).children(triageChip.label),
			!isCompact && incident.errorIssueId !== null && LinkedIssueChip(h, incident.errorIssueId),
			RelativeTime(h, {
				value: isStale ? incident.lastTriggeredAt : incident.firstTriggeredAt,
				nowMs: options.nowMs,
				timeZone: options.timeZone,
				prefix: isStale ? "last seen" : undefined,
				className:
					"relative z-10 w-28 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground",
			}),
		)
}
