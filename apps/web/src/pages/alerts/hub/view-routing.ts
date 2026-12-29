import { latestDelivery } from "@maple/web-data/alerts/rule-status"
import { GatedMenuEntries, GatedSwitch } from "../../../kit/GatedControl"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { AlertDeliveryEventDocument, AlertDestinationDocument } from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { destinationProvider } from "../model/shared/providers"
import { HubMessage as Message } from "./messages"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { type HubState as Model, listOf } from "./state"
import { destinationMenuId } from "./def"
import { chainsSection } from "./view-chains"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Option } from "effect"
import { canManageAlerts } from "./state"
import type { Html } from "effect/ui/html"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Separator } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { makeClientErrorBody } from "@maple/web-data/lib/error-messages"
import { DividedList } from "@maple/views/kit/Rule"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { DELIVERY_PAGE_SIZE } from "../model/shared/commands"
import { deliveryLog, deliveryStrip, isLogCut } from "./view-routing-log"

export const HEALTH_WINDOW = 20
// Below 760px of list (a phone) the controls take a line under the destination; the type (the logo
// says it), the delivery strip and the last delivery drop instead of the list scrolling sideways.
// The head and each row are their own grids, so the controls' track is fixed to keep them in line.
export const DESTINATION_ROW_GRID =
	"grid grid-cols-[minmax(0,1fr)] items-center gap-x-4 gap-y-2 @min-[760px]/destinations:gap-y-4 @min-[760px]/destinations:grid-cols-[minmax(0,1fr)_110px_140px_110px_9rem]"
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
					destinationsSection(h, model, inputs),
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
							`The newest ${DELIVERY_PAGE_SIZE} notification attempts across alert destinations, queued and retried ones included.`,
						),
					),
					deliveryLog(h, model, inputs),
				),
		)
}

const DESTINATIONS_SYNC_UNAVAILABLE = makeClientErrorBody({
	_tag: "@maple/web/errors/SyncUnavailable",
	code: "sync_unavailable",
	title: "Couldn't load destinations",
	message: "Live sync is unavailable.",
	retryable: false,
	recovery: "retry",
})

const destinationsSection = (h: H, model: Model, inputs: RoutingInputs) => {
	if (!model.isDestinationsLoaded)
		return model.isDestinationsFailed
			? ErrorState(h, {
					failure: DESTINATIONS_SYNC_UNAVAILABLE,
					title: "Couldn't load destinations",
					onRetry: Message.ClickedRetryLoad(),
					className: "py-12",
				})
			: h.div
					.class("space-y-3")
					.children(
						Skeleton(h, { className: "h-24 w-full" }),
						Skeleton(h, { className: "h-24 w-full" }),
					)
	if (inputs.destinations.length === 0)
		return Empty(h, "py-12").children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PaperPlaneIcon", { size: 18 })),
				EmptyTitle(h).children("No destinations yet"),
				EmptyDescription(h).children(
					"Add Slack, PagerDuty, or webhook destinations before creating alert rules.",
					canManageAlerts(model) ? [] : [" Ask an admin or engineer to add one."],
				),
			),
			EmptyActions(h).children(
				GatedControl(h, model, "alerts:manage", (isDisabled) =>
					Button(h, { size: "sm", isDisabled }, [Icon(h, "PlusIcon"), "Add destination"]).on(
						"click",
						Message.ClickedNewDestination(),
					),
				),
				PageDocsLink(h, "destinations"),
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
				Arr.map(inputs.destinations, (destination) => destinationRow(h, model, inputs, destination)),
			),
		),
	)
}

const healthTone = (
	destination: AlertDestinationDocument,
	recent: ReadonlyArray<AlertDeliveryEventDocument>,
	latest: AlertDeliveryEventDocument | null,
): Tone => {
	if (!destination.enabled) return destination.disabledAt != null ? "crit" : "neutral"
	if (recent[0]?.status === "failed") return "crit"
	if (Arr.some(recent, (event) => event.status === "failed")) return "warn"
	return latest === null || latest.status === "skipped" || latest.status === "silenced" ? "neutral" : "ok"
}

/** The strip and the last delivery; neither says "none" or "never" before the log is read. */
const deliveryHealth = (
	h: H,
	model: Model,
	inputs: RoutingInputs,
	events: ReadonlyArray<AlertDeliveryEventDocument>,
	recent: ReadonlyArray<AlertDeliveryEventDocument>,
) => {
	const log = model.routingDeliveries
	if (log._tag === "Loading")
		return {
			strip: Skeleton(h, { className: "h-3.5 w-20" }),
			last: Skeleton(h, { className: "h-3.5 w-12" }),
		}
	if (log._tag === "Failed")
		return {
			strip: Typography(h, { size: "xs", tone: "muted" }).children(EMPTY_VALUE),
			last: EMPTY_VALUE,
		}
	const isCut = isLogCut(log.value)
	const failed = Arr.filter(recent, (event) => event.status === "failed").length
	return {
		strip: deliveryStrip(h, recent, failed, isCut),
		last: Option.match(
			Arr.findFirst(events, (event) => event.status === "success"),
			{
				onNone: () => (isCut ? EMPTY_VALUE : "never"),
				onSome: (event) =>
					RelativeTime(h, {
						value: event.scheduledAt,
						nowMs: inputs.nowMs,
						timeZone: inputs.timeZone,
						variant: "short",
					}),
			},
		),
	}
}

/** The Model owns the row's menu, the test and delete pending state, and the confirm dialog. */
export const destinationRow = (
	h: H,
	model: Model,
	inputs: RoutingInputs,
	destination: AlertDestinationDocument,
) => {
	const events = Arr.filter(
		listOf(model.routingDeliveries),
		(event) => event.destinationId === destination.id,
	)
	const recent = Arr.take(events, HEALTH_WINDOW)
	const health = deliveryHealth(h, model, inputs, events, recent)
	const provider = destinationProvider(destination.type, destination.chatConnector ?? undefined)
	const problem =
		!destination.enabled && destination.disabledReason
			? `Maple stopped delivering here after repeated failures: ${destination.disabledReason}`
			: destination.lastTestError
	const menuId = destinationMenuId(destination.id)
	const entries: ReadonlyArray<MenuEntry<Message>> = [
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{
			_tag: "Item",
			value: "delete",
			label: "Delete",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: model.model.deletingDestinationIds.includes(destination.id),
		},
	]
	return h.li
		.class("px-4 py-3")
		.key(destination.id)
		.children(
			h.div.class(DESTINATION_ROW_GRID).children(
				HStack(h, {
					gap: "3",
					shrink: true,
					className: cn(!destination.enabled && "opacity-60"),
				}).children(
					StatusDot(h, {
						tone: healthTone(destination, recent, latestDelivery(events)),
						size: "lg",
					}),
					ProviderLogo(h, {
						type: destination.type,
						chatConnector: destination.chatConnector ?? undefined,
						size: 28,
						isBare: true,
						className: hstackClass({ className: "shrink-0" }),
						isLogoBroken: model.model.brokenLogos.includes(destination.type),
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
				h.div.class(cn("min-w-0", WIDE_ONLY)).children(health.strip),
				h.span
					.class(
						typographyClass({
							size: "xs",
							tone: "muted",
							numeric: true,
							align: "right",
							className: WIDE_ONLY,
						}),
					)
					.children(
						!destination.enabled
							? h.span
									.class(destination.disabledAt != null ? "text-severity-error" : undefined)
									.children(destination.disabledAt != null ? "auto-disabled" : "disabled")
							: health.last,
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
								isLoading: model.model.testingDestinationIds.includes(destination.id),
							},
							[Icon(h, "CheckIcon"), "Test"],
						).on("click", Message.ClickedTestDestination({ destinationId: destination.id })),
					),
					RowActionsMenu(h, {
						key: menuId,
						id: menuId,
						entries: GatedMenuEntries(model, "alerts:manage", entries),
						label: `Actions for ${destination.name}`,
						onEmit: (event) =>
							event._tag === "SelectedItem"
								? Message.PickedRowAction({ menuId, value: event.value })
								: undefined,
					}),
				),
			),
			problem ? [h.p.class("mt-2 break-words pl-5 text-xs text-severity-error").children(problem)] : [],
		)
}
