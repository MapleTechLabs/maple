// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr } from "effect"
import {
	getPlatformColor,
	getServiceMapNodeColor,
	type ServiceMapColorMode,
} from "../../service-map/graph/service-map-utils"
import { Popover, PopoverPortal, PopoverWithTrigger } from "../Popover"
import { Pressable } from "../Pressable"
import { HStack } from "../Stack"
import { StatusDot } from "../StatusDot"
import { styleText } from "../style-text"
import { Typography } from "../Typography"

// The service map legend (Effect UI), as `service-map/map/legend`, with the "+N more" popover
// listing every service. The owner keeps the popover's `open`.

const LEGEND_PLATFORMS = [
	["kubernetes", "Kubernetes"],
	["cloudflare", "Cloudflare"],
	["gcp", "Google Cloud"],
	["vercel", "Vercel"],
	["lambda", "Lambda"],
	["web", "Web"],
	["unknown", "Unknown"],
] as const

const swatchBox = <M>(h: Html.H<M>, color: string) =>
	h.div.attrs({ class: "size-2.5 rounded-sm shrink-0", style: styleText({ "background-color": color }) })

const swatch = <M>(h: Html.H<M>, color: string, label: string) =>
	HStack(h, { gap: "1.5" }).children(
		swatchBox(h, color),
		Typography(h, { weight: "medium" }).children(label),
	)

const serviceSwatchColor = (service: string) =>
	getServiceMapNodeColor({ label: service, kind: "service", errorRate: 0 }, "service")

const health = <M>(h: Html.H<M>, tone: "ok" | "warn" | "crit", label: string) =>
	HStack(h, { gap: "1.5" }).children(StatusDot(h, { tone, size: "lg" }), h.span(label))

/** The popover's grid: every service with its swatch. */
const allServices = <M>(h: Html.H<M>, services: ReadonlyArray<string>) =>
	h.div
		.class("grid grid-cols-2 gap-2 text-2xs")
		.children(
			Arr.map(services, (service) =>
				HStack(h, { gap: "1.5", shrink: true }).children(
					swatchBox(h, serviceSwatchColor(service)),
					Typography(h, { weight: "medium", truncate: true }).children(service),
				),
			),
		)

const morePopover = <M>(
	h: Html.H<M>,
	services: ReadonlyArray<string>,
	isOpen: boolean,
	onOpenChange: (isOpen: boolean) => M,
) =>
	Popover(h, {
		key: "service-map-legend",
		props: { id: "service-map-legend", open: isOpen, align: "start", side: "top" },
		onEmit: {
			RequestedOpen: () => onOpenChange(true),
			RequestedClose: () => onOpenChange(false),
		},
		view: (popover) =>
			h.div.class("contents").children(
				PopoverWithTrigger(
					h,
					popover,
					popover.trigger(
						Pressable(h, {
							className: "font-medium hover:text-foreground active:text-foreground",
						}).children("+", String(Num.subtract(services.length, 3)), " more"),
					),
					PopoverPortal(h, popover, { className: "w-64 p-3" }).children(allServices(h, services)),
				),
			),
	})

export type MapLegendInputs<M> = Readonly<{
	colorMode: ServiceMapColorMode
	services: ReadonlyArray<string>
	isMoreOpen: boolean
	onMoreOpenChange: (isOpen: boolean) => M
}>

export const ServiceMapLegend = <M>(h: Html.H<M>, inputs: MapLegendInputs<M>) => {
	const { colorMode, services } = inputs
	return HStack(h, {
		align: "center",
		wrap: true,
		className:
			"gap-x-4 gap-y-2 border-t bg-surface-sunken px-3 py-2.5 text-2xs text-muted-foreground shrink-0",
	}).children(
		h.span.class("font-medium max-sm:hidden").children("Drag nodes to arrange"),
		h.span.class("text-foreground-faint max-sm:hidden").children("·"),
		h.span.class("font-medium max-sm:hidden").children("Scroll to zoom"),
		colorMode === "service" && services.length > 0
			? [
					h.span.class("text-foreground-faint max-sm:hidden").children("·"),
					...Arr.map(services.slice(0, 3), (service) =>
						swatch(h, serviceSwatchColor(service), service),
					),
					...(services.length > 3
						? [morePopover(h, services, inputs.isMoreOpen, inputs.onMoreOpenChange)]
						: []),
				]
			: [],
		colorMode === "platform"
			? [
					Typography(h, { tone: "faint" }).children("·"),
					...Arr.map(LEGEND_PLATFORMS, ([platform, label]) =>
						swatch(h, getPlatformColor(platform === "unknown" ? undefined : platform), label),
					),
				]
			: [],
		h.span.class("flex-1"),
		HStack(h, { gap: "3" }).children(
			health(h, "ok", "Healthy"),
			health(h, "warn", "Degraded"),
			health(h, "crit", "Error"),
		),
	)
}
