// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { GatedLinkButton, GatedSwitch } from "../../../kit/GatedControl"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { AlertDeliveryEventDocument, AlertDestinationDocument } from "@maple/domain/http"
import { pluralize } from "@maple/ui/lib/format"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	deliveryStatusMeta,
	eventTypeMeta,
	formatAlertDateTime,
	formatAlertTime,
	groupDeliveryEventsByDay,
} from "@maple/web-data/alerts/form-utils"
import { AsyncData } from "foldkit"
import * as Menu from "@maple/views/ui/menu"
import { destinationProvider, providerLogo } from "../../../../page/alerts/shared/providers"
import { createHref } from "../../../../page/kit/alert-links"
import { HubMessage as Message } from "./messages"
import { type Model } from "./model"
import { destinationMenuId } from "./update"
import { chainsSection } from "./view-chains"
import { typographyClass } from "@maple/views/ui/typography"
import { stripClass } from "@maple/views/ui/rule"
import { hstackClass } from "@maple/views/ui/stack"
import { Array as Arr, Option } from "effect"
import { canManageAlerts } from "../../../../page/kit/session-grants"
import { gatedEntries } from "../../../../page/kit/gated-controls"
import type { Html } from "@effect/ui/html"
import { GatedControl } from "@/native/kit/GatedControl"
import { RelativeTime } from "@/native/kit/RelativeTime"
import { SectionHeading } from "@/native/kit/SectionHeading"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Badge, Separator } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"

export const HEALTH_WINDOW = 20
// Below 760px of list (a phone) the controls take a line under the destination; the type (the logo
// says it), the delivery strip and the last delivery drop instead of the list scrolling sideways.
export const DESTINATION_ROW_GRID =
	"grid grid-cols-[minmax(0,1fr)] items-center gap-x-4 gap-y-2 @min-[760px]/destinations:gap-y-4 @min-[760px]/destinations:grid-cols-[minmax(0,1fr)_110px_140px_110px_auto]"
/** The classes of the box around the destination list: it is the container the rows measure. */
export const DESTINATION_LIST_CONTAINER = "@container/destinations"
const WIDE_ONLY = "hidden @min-[760px]/destinations:block"

type H = Html.H<Message>

export type RoutingInputs = Readonly<{
	destinations: ReadonlyArray<AlertDestinationDocument>
	timeZone: string
	nowMs: number
}>

export const routingTab = (h: H, model: Model, inputs: RoutingInputs) => {
	const deliveries = AsyncData.getData(model.routingDeliveries.data)
	const events = deliveries._tag === "Some" ? deliveries.value : []
	return h.div
		.class("space-y-8")
		.children(
			h.section
				.class("space-y-4")
				.children(
					h.div(
						SectionHeading(h, { title: "Destinations" }),
						Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
							"Where rules send incidents. Health is read from each destination's last",
							" ",
							String(HEALTH_WINDOW),
							" delivery attempts.",
						),
					),
					destinationsSection(h, model, inputs, events),
				),
			Separator(h, "horizontal", undefined),
			chainsSection(h, model),
			Separator(h, "horizontal", undefined),
			h.section
				.class("space-y-4")
				.children(
					h.div(
						SectionHeading(h, { title: "Delivery log" }),
						Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
							"Every queued, retried, and completed notification attempt across alert destinations.",
						),
					),
					deliveryLog(h, model, inputs),
				),
		)
}

const destinationsSection = (
	h: H,
	model: Model,
	inputs: RoutingInputs,
	events: ReadonlyArray<AlertDeliveryEventDocument>,
) => {
	if (model.destinations === null)
		return h.div
			.class("space-y-3")
			.children(Skeleton(h, { className: "h-24 w-full" }), Skeleton(h, { className: "h-24 w-full" }))
	if (inputs.destinations.length === 0)
		return Empty(h, "py-12").children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PaperPlaneIcon", { size: 18 })),
				EmptyTitle(h).children("No destinations yet"),
				EmptyDescription(h).children(
					"Add Slack, PagerDuty, or webhook destinations before creating alert rules.",
					canManageAlerts(model) ? [] : [" Ask an org admin to add one."],
				),
			),
			EmptyActions(h).children(
				GatedControl(h, model, "alerts:manage", (isDisabled) =>
					Button(h, { size: "sm", isDisabled }, [Icon(h, "PlusIcon"), "Add destination"]).on(
						"click",
						Message.ClickedNewDestination(),
					),
				),
				DocsLink(h, "destinations"),
			),
		)
	return BorderedBox(h, { overflow: "hidden", className: DESTINATION_LIST_CONTAINER }).children(
		h.div(
			h.div
				.class(
					cn(
						DESTINATION_ROW_GRID,
						typographyClass({ size: "xs", tone: "muted", className: stripClass("head") }),
					),
				)
				.children(
					h.span("Destination"),
					h.span.class(WIDE_ONLY).children("Type"),
					h.span.class(WIDE_ONLY).children("Last ", String(HEALTH_WINDOW), " attempts"),
					h.span.class(cn("text-right", WIDE_ONLY)).children("Last delivered"),
					h.span.class(WIDE_ONLY),
				),
			DividedList(h, { as: "ul", bordered: false }).children(
				Arr.map(inputs.destinations, (destination) =>
					destinationRow(h, model, inputs, {
						destination,
						recent: Arr.filter(events, (event) => event.destinationId === destination.id).slice(
							0,
							HEALTH_WINDOW,
						),
					}),
				),
			),
		),
	)
}

const healthTone = (
	destination: AlertDestinationDocument,
	recent: ReadonlyArray<AlertDeliveryEventDocument>,
): Tone => {
	if (!destination.enabled) return destination.disabledAt != null ? "crit" : "neutral"
	if (recent[0]?.status === "failed") return "crit"
	if (Arr.some(recent, (event) => event.status === "failed")) return "warn"
	return recent.length > 0 ? "ok" : "neutral"
}

type RowInputs = Readonly<{
	destination: AlertDestinationDocument
	recent: ReadonlyArray<AlertDeliveryEventDocument>
}>

/** The Model owns the row's menu, the test and delete pending state, and the confirm dialog. */
export const destinationRow = (h: H, model: Model, inputs: RoutingInputs, row: RowInputs) => {
	const { destination, recent } = row
	const provider = destinationProvider(destination.type, destination.chatConnector ?? undefined)
	const lastSuccess = Arr.findFirst(recent, (event) => event.status === "success")
	const failed = Arr.filter(recent, (event) => event.status === "failed").length
	const problem =
		!destination.enabled && destination.disabledReason
			? `Maple stopped delivering here after repeated failures: ${destination.disabledReason}`
			: destination.lastTestError
	const menuId = destinationMenuId(destination.id)
	const entries: ReadonlyArray<MenuEntry> = [
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{
			_tag: "Item",
			value: "delete",
			label: "Delete",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: model.deletingDestinationIds.includes(destination.id),
		},
	]
	return h.li
		.class("px-4 py-3")
		.key(destination.id)
		.children(
			h.div.class(DESTINATION_ROW_GRID).children(
				h.div
					.class(cn(hstackClass({ gap: "3", shrink: true }), !destination.enabled && "opacity-60"))
					.children(
						StatusDot(h, { tone: healthTone(destination, recent), size: "lg" }),
						providerLogo(h, {
							type: destination.type,
							chatConnector: destination.chatConnector ?? undefined,
							size: 28,
							isBare: true,
							className: hstackClass({ className: "shrink-0" }),
							isLogoBroken: model.brokenLogos.includes(destination.type),
							onLogoError: Message.FailedLoadProviderLogo({ type: destination.type }),
						}),
						h.div.class("min-w-0").children(
							Typography(h, {
								size: "sm",
								weight: "medium",
								truncate: true,
								as: "p",
							}).children(destination.name),
							Typography(h, {
								size: "xs",
								tone: "muted",
								mono: true,
								truncate: true,
								as: "p",
							}).children(destination.summary),
						),
					),
				Typography(h, { size: "xs", tone: "muted", className: WIDE_ONLY }).children(provider.label),
				h.div.class(cn("min-w-0", WIDE_ONLY)).children(deliveryStrip(h, recent, failed)),
				h.span.class(cn("text-right text-xs text-muted-foreground tabular-nums", WIDE_ONLY)).children(
					!destination.enabled
						? h.span
								// EUI-TODO: attributes `destination.disabledAt != null ? [h.Class("text-severity-error")] : []` are not a literal list; chain them by hand
								.children(destination.disabledAt != null ? "auto-disabled" : "disabled")
						: Option.match(lastSuccess, {
								onNone: () => "never",
								onSome: (event) =>
									RelativeTime(h, {
										value: event.scheduledAt,
										nowMs: inputs.nowMs,
										timeZone: inputs.timeZone,
										variant: "short",
									}),
							}),
				),
				HStack(h, { gap: "2", justify: "end" }).children(
					GatedSwitch(
						h,
						model,
						"alerts:manage",
						SwitchControl(h, {
							id: `destination-switch-${destination.id}`,
							inputId: `destination-switch-input-${destination.id}`,
							isChecked: destination.enabled,
							isDisabled: !canManageAlerts(model),
							ariaLabel: destination.enabled ? "Disable destination" : "Enable destination",
							onToggle: Message.ClickedToggleDestination({ destinationId: destination.id }),
						}),
					),
					GatedControl(h, model, "alerts:manage", (isDisabled) =>
						Button(
							h,
							{
								size: "sm",
								variant: "outline",
								isDisabled,
								isLoading: model.testingDestinationIds.includes(destination.id),
							},
							[Icon(h, "CheckIcon"), "Test"],
						).on("click", Message.ClickedTestDestination({ destinationId: destination.id })),
					),
					RowActionsMenu(h, {
						slotId: menuId,
						model: model.menus[menuId] ?? Menu.init(menuId),
						entries: gatedEntries(model, "alerts:manage", entries),
						label: `Actions for ${destination.name}`,
						toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
					}),
					// EUI-TODO: rowActionsMenu is `RowActionsMenu(h, { key, id, entries, onEmit, label, className })` from @maple/views/kit/RowActionsMenu now: it mounts its own `Menu`, no submodel
				),
			),
			problem ? [h.p.class("mt-2 break-words pl-5 text-xs text-severity-error").children(problem)] : [],
		)
}

const ATTEMPT_CLASS = new Map<AlertDeliveryEventDocument["status"], string>([
	["success", "bg-severity-info"],
	["failed", "bg-severity-error"],
	["queued", "bg-foreground-faint"],
	["processing", "bg-foreground-faint"],
])

const deliveryStrip = (h: H, recent: ReadonlyArray<AlertDeliveryEventDocument>, failed: number) => {
	if (recent.length === 0) return Typography(h, { size: "xs", tone: "muted" }).children("No deliveries yet")
	const pending = Arr.filter(
		recent,
		(event) => event.status === "queued" || event.status === "processing",
	).length
	const total = recent.length
	// One attempt reads as itself, not "1 of the last 1 attempts".
	const summary =
		total === 1
			? failed > 0
				? "The last attempt failed"
				: pending > 0
					? "The last attempt is pending"
					: "The last attempt was delivered"
			: failed > 0
				? `${failed} of the last ${total} attempts failed`
				: pending > 0
					? `${total - pending} of the last ${total} attempts delivered, ${pending} pending`
					: `Last ${total} attempts delivered`
	return HStack(h, { align: "stretch", as: "span", className: "h-3.5 cursor-default gap-px" })
		.attrs({ "data-slot": "tooltip-trigger", "aria-label": summary })
		.attrs(tooltipTrigger(summary))
		.children(
			Arr.map([...recent].reverse(), (event) =>
				h.span.class(cn("w-1 rounded-2xs", ATTEMPT_CLASS.get(event.status))).key(event.id),
			),
		)
}

const deliveryLog = (h: H, model: Model, inputs: RoutingInputs) =>
	AsyncData.match(model.routingDeliveries.data, {
		onIdle: () => logSkeleton(h),
		onLoading: () => logSkeleton(h),
		onFailure: (failure) => ErrorState(h, { failure, title: "Couldn't load delivery history" }),
		onRefreshing: (events) => logTable(h, model, inputs, events),
		onStale: ({ data }) => logTable(h, model, inputs, data),
		onSuccess: (events) => logTable(h, model, inputs, events),
	})

const logSkeleton = (h: H) =>
	h.div
		.class("space-y-2")
		.children(
			Skeleton(h, { className: "h-10 w-full" }),
			Skeleton(h, { className: "h-10 w-full" }),
			Skeleton(h, { className: "h-10 w-full" }),
		)

const logTable = (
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
				DocsLink(h, "destinations"),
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

const logRow = (h: H, model: Model, inputs: RoutingInputs, event: AlertDeliveryEventDocument) => {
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
			h.span
				.class(cn("flex items-center gap-1.5 text-xs font-medium", TONE_TEXT[ev.tone]))
				.children(StatusDot(h, { tone: ev.tone }), ev.label),
		),
		TableCell(h).children(
			HStack(h, { gap: "2", as: "span" }).children(
				providerLogo(h, {
					type: event.destinationType,
					chatConnector: chatConnector ?? undefined,
					size: 32,
					isBare: true,
					className: hstackClass({ className: "shrink-0" }),
					isLogoBroken: model.brokenLogos.includes(event.destinationType),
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
				: event.providerReference
					? [
							Typography(h, {
								size: "xs",
								tone: "muted",
								truncate: true,
								className: "block",
							}).children(event.providerReference),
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
