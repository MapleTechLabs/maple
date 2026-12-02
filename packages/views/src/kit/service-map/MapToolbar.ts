// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr, Option } from "effect"
import { Message } from "../../service-map/map/service-map"
import type { ColorMode, Focus } from "../../service-map/map/state"
import { FOCUS_COMBOBOX_ID, TRAFFIC_FILTER_STEPS } from "../../service-map/map/toolbar"
import { Button } from "../Button"
import { Combobox } from "../Combobox"
import { ComboboxView } from "../ComboboxView"
import { Separator } from "../Display"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { Select, type SelectEntry, SelectView } from "../Select"
import { ServiceLabel } from "../ServiceLabel"
import { HStack } from "../Stack"
import { Toggle } from "../Toggle"
import { Tooltip, type TooltipParts, TooltipPortal } from "../Tooltip"

// The service map toolbar (Effect UI), as `service-map/map/toolbar`: focus a service (or the focus
// chip, depth and "Hide rest"), the traffic threshold, colour mode and Re-sort. The kit's Select,
// Combobox and Tooltip own their popups; a pick reaches the map as its `Picked*` message.

const TIP_RESORT = "service-map-tip-resort"
const TIP_HIDE_REST = "service-map-tip-hide-rest"
const TIP_HIDDEN = "service-map-tip-hidden"

export type MapToolbarInputs<M> = Readonly<{
	focus: Option.Option<Focus>
	services: ReadonlyArray<string>
	minTrafficPct: number
	colorMode: ColorMode
	hiddenNodeCount: number
	hiddenEdgeCount: number
	showPresentationControls: boolean
	toMessage: (message: Message) => M
}>

const trafficStepLabel = (pct: number): string => (pct === 0 ? "All traffic" : `> ${pct}% of peak`)

const item = (value: string, label: string): SelectEntry => ({ _tag: "Item", item: { value, label } })

const DEPTH_ENTRIES: ReadonlyArray<SelectEntry> = [item("1", "1 hop"), item("2", "2 hops")]
const TRAFFIC_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(TRAFFIC_FILTER_STEPS, (pct) =>
	item(String(pct), trafficStepLabel(pct)),
)
const COLOR_ENTRIES: ReadonlyArray<SelectEntry> = [
	item("service", "Service"),
	item("health", "Health"),
	item("platform", "Platform"),
]

/** Select parts land in the bar itself: the trigger and its hidden input are flex siblings. */
const contents = <M>(h: Html.H<M>, parts: ReadonlyArray<View.Content<M>>) =>
	h.div.class("contents").children(parts)

const focusCombobox = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>) =>
	Combobox(h, {
		key: FOCUS_COMBOBOX_ID,
		props: {
			id: FOCUS_COMBOBOX_ID,
			mode: "single",
			items: inputs.services,
			selected: [],
			isUnfiltered: true,
		},
		onEmit: (event) =>
			event._tag === "ChangedValue"
				? inputs.toMessage(Message.PickedFocusService({ serviceId: event.value }))
				: undefined,
		view: (combobox) => {
			const { field, rest } = ComboboxView(h, combobox, {
				items: inputs.services,
				placeholder: "Focus a service…",
				emptyText: "No services match",
				size: "sm",
				showTrigger: false,
				isUnfiltered: true,
				anchorsInput: true,
				className: "w-full",
				startAddon: Icon(h, "MagnifierIcon", { size: 14 }).attr("stroke-width", "2"),
				renderItem: (service) => [ServiceLabel(h, { serviceName: service, dot: "sm" })],
			})
			// The wrapper carries the responsive width, not the input.
			return h.div.class("w-full sm:w-52").children(field, rest)
		},
	})

const focusControls = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>, focus: Focus, tooltip: TooltipParts) => [
	HStack(h, {
		gap: "1.5",
		align: "center",
		as: "span",
		className: "h-7 rounded-lg border border-input bg-background pr-1 pl-2 text-sm dark:bg-input/32",
	}).children(
		ServiceLabel(h, { serviceName: focus.serviceId, dot: "sm", weight: "medium", className: "max-w-40" }),
		IconButton(
			h,
			{
				size: "icon-xs",
				label: "Clear focus",
				className:
					"-mr-0.5 size-5 text-muted-foreground hover:text-foreground active:text-foreground sm:size-5",
			},
			[Icon(h, "XmarkIcon")],
		).on("click", inputs.toMessage(Message.ClickedClearFocus())),
	),
	Select(h, {
		key: "service-map-depth",
		props: { id: "service-map-depth", value: String(focus.hops), entries: DEPTH_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => inputs.toMessage(Message.PickedFocusDepth({ value })) },
		view: (select) =>
			contents(
				h,
				SelectView(h, select, {
					entries: DEPTH_ENTRIES,
					size: "sm",
					className: "min-w-0",
					ariaLabel: "Focus depth",
				}),
			),
	}),
	tooltip.trigger(
		Toggle(
			h,
			{
				variant: "outline",
				size: "sm",
				className: "px-2.5",
				isPressed: focus.mode === "hide",
				onClick: inputs.toMessage(Message.ClickedToggleHideRest()),
			},
			["Hide rest"],
		),
		TIP_HIDE_REST,
	),
]

const tipContent = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>, triggerId: string) =>
	h.p(
		triggerId === TIP_RESORT
			? "Discard manual positions and auto-arrange"
			: triggerId === TIP_HIDE_REST
				? "Remove everything outside the neighborhood and re-layout, instead of fading it"
				: ["Below ", String(inputs.minTrafficPct), "% of the peak edge rate. Click to show all"],
	)

const hiddenButton = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>, tooltip: TooltipParts) =>
	tooltip
		.trigger(
			Button(h, { variant: "ghost", size: "sm", className: "text-muted-foreground" }, [
				inputs.hiddenNodeCount > 0 ? `${countLabel(inputs.hiddenNodeCount, "service")} · ` : null,
				`${countLabel(inputs.hiddenEdgeCount, "edge")} hidden`,
			]),
			TIP_HIDDEN,
		)
		.on("click", inputs.toMessage(Message.ClickedShowAllTraffic()))

const presentationControls = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>, tooltip: TooltipParts) =>
	Select(h, {
		key: "service-map-color",
		props: { id: "service-map-color", value: inputs.colorMode, entries: COLOR_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => inputs.toMessage(Message.PickedColorMode({ value })) },
		view: (select) =>
			HStack(h, { gap: "2", className: "ml-auto" }).children(
				SelectView(h, select, {
					entries: COLOR_ENTRIES,
					size: "sm",
					className: "min-w-0 capitalize",
					ariaLabel: "Color nodes by",
					leading: [Icon(h, "PaletteIcon", { size: 14, className: "text-muted-foreground" })],
					// The value shows raw, capitalized by CSS.
					renderValue: (value) => [value],
				}),
				tooltip
					.trigger(
						Button(
							h,
							{ variant: "outline", size: "sm", className: "max-sm:size-8 max-sm:px-0" },
							[
								Icon(h, "ArrowRotateAnticlockwiseIcon"),
								h.span.class("max-sm:sr-only").children("Re-sort"),
							],
						),
						TIP_RESORT,
					)
					.attr("aria-label", "Re-sort")
					.on("click", inputs.toMessage(Message.ClickedResort())),
			),
	})

const trafficSelect = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>) =>
	Select(h, {
		key: "service-map-traffic",
		props: { id: "service-map-traffic", value: String(inputs.minTrafficPct), entries: TRAFFIC_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => inputs.toMessage(Message.PickedTrafficThreshold({ value })) },
		view: (select) =>
			contents(
				h,
				SelectView(h, select, {
					entries: TRAFFIC_ENTRIES,
					size: "sm",
					className: "min-w-0",
					ariaLabel: "Traffic threshold",
				}),
			),
	})

const bar = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>, tooltip: TooltipParts) =>
	HStack(h, {
		gap: "2",
		align: "center",
		wrap: true,
		className: "shrink-0 border-b bg-surface-sunken px-3 py-2",
	}).children(
		Option.match(inputs.focus, {
			onNone: () => [focusCombobox(h, inputs)],
			onSome: (focus) => focusControls(h, inputs, focus, tooltip),
		}),
		Separator(h, "vertical", "hidden h-5 sm:block"),
		trafficSelect(h, inputs),
		inputs.hiddenNodeCount > 0 || inputs.hiddenEdgeCount > 0 ? hiddenButton(h, inputs, tooltip) : null,
		inputs.showPresentationControls ? presentationControls(h, inputs, tooltip) : null,
		TooltipPortal(h, tooltip)?.children(tipContent(h, inputs, tooltip.triggerId)) ?? null,
	)

/** The bar, its three tooltips sharing one Tooltip. */
export const ServiceMapToolbar = <M>(h: Html.H<M>, inputs: MapToolbarInputs<M>) =>
	Tooltip(h, {
		key: "service-map-toolbar-tip",
		props: { id: "service-map-toolbar-tip", side: "bottom" },
		view: (tooltip) => bar(h, inputs, tooltip),
	})
