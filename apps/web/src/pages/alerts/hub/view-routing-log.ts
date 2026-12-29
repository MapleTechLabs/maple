/** The Routing section's delivery health strip and its delivery log. */
import type { Html } from "effect/ui/html"
import type { RoutingInputs } from "./view-routing"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import type { AlertDeliveryEventDocument } from "@maple/domain/http"
import { pluralize } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	deliveryStatusMeta,
	eventTypeMeta,
	formatAlertDateTime,
	formatAlertTime,
	groupDeliveryEventsByDay,
} from "@maple/web-data/alerts/form-utils"
import { createHref } from "../../../kit/alert-links"
import { DELIVERY_PAGE_SIZE } from "../model/shared/commands"
import { HubMessage as Message } from "./messages"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { type HubState as Model } from "./state"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Option } from "effect"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const ATTEMPT_CLASS = {
	success: "bg-severity-info",
	failed: "bg-severity-error",
	queued: "bg-foreground-faint",
	processing: "bg-foreground-faint",
	silenced: "bg-foreground-faint",
	skipped: "bg-foreground-faint",
} satisfies Record<AlertDeliveryEventDocument["status"], string>

/** One page of the org's log: a full one can hold none of a quiet destination's deliveries. */
export const isLogCut = (events: ReadonlyArray<AlertDeliveryEventDocument>): boolean =>
	events.length >= DELIVERY_PAGE_SIZE

export const deliveryStrip = (
	h: H,
	recent: ReadonlyArray<AlertDeliveryEventDocument>,
	failed: number,
	isCut: boolean,
) => {
	if (recent.length === 0)
		return Typography(h, { size: "xs", tone: "muted" }).children(
			isCut ? "None recently" : "No deliveries yet",
		)
	const pending = Arr.filter(
		recent,
		(event) => event.status === "queued" || event.status === "processing",
	).length
	const notSent = Arr.filter(
		recent,
		(event) => event.status === "skipped" || event.status === "silenced",
	).length
	const delivered = Arr.filter(recent, (event) => event.status === "success").length
	const total = recent.length
	// One attempt reads as itself, not "1 of the last 1 attempts".
	const summary =
		total === 1
			? failed > 0
				? "The last attempt failed"
				: pending > 0
					? "The last attempt is pending"
					: notSent > 0
						? "The last attempt was not sent"
						: "The last attempt was delivered"
			: failed > 0
				? `${failed} of the last ${total} attempts failed`
				: delivered === total
					? `Last ${total} attempts delivered`
					: Arr.join(
							[
								`${delivered} of the last ${total} attempts delivered`,
								...(pending > 0 ? [`${pending} pending`] : []),
								...(notSent > 0 ? [`${notSent} not sent`] : []),
							],
							", ",
						)
	return HStack(h, { align: "stretch", as: "span", className: "h-3.5 cursor-default gap-px" })
		.attrs({ "data-slot": "tooltip-trigger", "aria-label": summary })
		.attrs(tooltipTrigger(summary))
		.children(
			Arr.map([...recent].reverse(), (event) =>
				h.span.class(cn("w-1 rounded-2xs", ATTEMPT_CLASS[event.status])).key(event.id),
			),
		)
}

export const deliveryLog = (h: H, model: Model, inputs: RoutingInputs) =>
	model.routingDeliveries._tag === "Loading"
		? logSkeleton(h)
		: model.routingDeliveries._tag === "Failed"
			? ErrorState(h, {
					failure: model.routingDeliveries.failure,
					title: "Couldn't load delivery history",
					onRetry: Message.ClickedRetryDeliveries(),
				})
			: logTable(h, model, inputs, model.routingDeliveries.value)

export const logSkeleton = (h: H) =>
	h.div
		.class("space-y-2")
		.children(
			Skeleton(h, { className: "h-10 w-full" }),
			Skeleton(h, { className: "h-10 w-full" }),
			Skeleton(h, { className: "h-10 w-full" }),
		)

export const logTable = (
	h: H,
	model: Model,
	inputs: RoutingInputs,
	events: ReadonlyArray<AlertDeliveryEventDocument>,
) => {
	if (events.length === 0)
		return Empty(h, "py-12").children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "TruckIcon", { size: 18 })),
				EmptyTitle(h).children("No notifications sent yet"),
				EmptyDescription(h).children(
					"Once rules start triggering, delivery attempts will show up here.",
				),
			),
			EmptyActions(h).children(
				GatedLinkButton(
					h,
					model,
					"alerts:manage",
					{ variant: "outline", size: "sm", href: createHref({}) },
					["Create an alert rule"],
				),
				PageDocsLink(h, "destinations"),
			),
		)
	const groups = groupDeliveryEventsByDay(events, inputs.timeZone, inputs.nowMs)
	return Table(h).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Status"], "w-36"),
				TableHead(h, ["Event"], "w-32"),
				TableHead(h, ["Destination"], "w-60"),
				TableHead(h, ["Detail"]),
				TableHead(h, ["Time"], "w-24 text-right"),
			),
		),
		TableBody(h).children(
			Arr.flatMap(groups, (group) => [
				TableRow(h).children(
					TableCell(h, "bg-surface-sunken py-1.5")
						.attr("colspan", "5")
						.children(
							Eyebrow(h, { className: hstackClass({ gap: "2" }) }, [
								group.label,
								Typography(h, { tone: "subtle", numeric: true }).children(
									String(group.events.length),
									" ",
									pluralize(group.events.length, "attempt"),
								),
							]),
						),
				),
				...Arr.map(group.events, (event) => logRow(h, model, inputs, event)),
			]),
		),
	)
}

export const logRow = (h: H, model: Model, inputs: RoutingInputs, event: AlertDeliveryEventDocument) => {
	const ev = eventTypeMeta[event.eventType]
	const status = deliveryStatusMeta[event.status]
	// Delivery events carry only the type; a `chat` destination's logo comes from its connector.
	const chatConnector = Option.getOrUndefined(
		Option.flatMapNullishOr(
			Arr.findFirst(inputs.destinations, (d) => d.id === event.destinationId),
			(d) => d.chatConnector,
		),
	)
	return TableRow(h).children(
		TableCell(h).children(
			HStack(h, { gap: "1.5", as: "span" }).children(
				Badge(h, { variant: status.variant, size: "sm" }).children(status.label),
				event.attemptNumber > 1
					? [
							Typography(h, { size: "2xs", tone: "warning", numeric: true })
								.attr("title", `Attempt ${event.attemptNumber}`)
								.children("↻", String(event.attemptNumber)),
						]
					: [],
			),
		),
		TableCell(h).children(
			HStack(h, {
				as: "span",
				gap: "1.5",
				className: cn("text-xs font-medium", TONE_TEXT[ev.tone]),
			}).children(StatusDot(h, { tone: ev.tone }), ev.label),
		),
		TableCell(h).children(
			HStack(h, { gap: "2", as: "span" }).children(
				ProviderLogo(h, {
					type: event.destinationType,
					chatConnector: chatConnector ?? undefined,
					size: 32,
					isBare: true,
					className: hstackClass({ className: "shrink-0" }),
					isLogoBroken: model.model.brokenLogos.includes(event.destinationType),
					onLogoError: Message.FailedLoadProviderLogo({ type: event.destinationType }),
				}),
				Typography(h, { weight: "medium", truncate: true }).children(event.destinationName),
			),
		),
		TableCell(h, "max-w-0").children(
			event.status === "failed"
				? [
						Typography(h, {
							size: "xs",
							tone: "error",
							truncate: true,
							className: "block",
						}).children(
							event.errorMessage ?? "Delivery failed",
							event.responseCode != null
								? [
										Typography(h, { tone: "muted" }).children(
											" · ",
											String(event.responseCode),
										),
									]
								: [],
						),
					]
				: event.status === "skipped" || event.providerReference
					? [
							Typography(h, {
								size: "xs",
								tone: "muted",
								truncate: true,
								className: "block",
							}).children(
								event.status === "skipped"
									? (event.providerMessage ?? "Nothing was sent")
									: event.providerReference,
							),
						]
					: [],
		),
		TableCell(h, "text-right").children(
			h.span
				.class("cursor-default text-muted-foreground tabular-nums")
				.attrs(tooltipTrigger(formatAlertDateTime(event.scheduledAt, inputs.timeZone)))
				.children(formatAlertTime(event.scheduledAt, inputs.timeZone)),
		),
	)
}
