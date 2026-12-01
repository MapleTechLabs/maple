// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { collapsiblePanelStyles } from "../ui/collapsible.styles"
import type { TraceStatus } from "../ui/trace"
import {
	traceCollapsibleContentStyles,
	traceCollapsibleStyles,
	traceCollapsibleTriggerIconStyles,
	traceCollapsibleTriggerStyles,
	traceDescriptionStyles,
	traceIconStyles,
	traceLineStyles,
	traceStyles,
	traceTitleStyles,
} from "../ui/trace.styles"
import { Icon } from "./Icon"
import { styleText } from "./style-text"

// `Trace` (Effect UI): an agent run's tool calls as a list of lines, each with an icon, a title, a
// description and an optional collapsible body, as `../ui/trace`. Each part returns its builder.

export type { TraceStatus } from "../ui/trace"

/** `slot` overrides `data-slot` (`<Trace data-slot="tool-group">`). */
export const Trace = <M>(h: Html.H<M>, className?: string, slot = "trace") =>
	h.div.attrs({ "data-slot": slot, class: cn(traceStyles, className) })

export const TraceLine = <M>(
	h: Html.H<M>,
	options: Readonly<{ status?: TraceStatus | undefined; className?: string | undefined }> = {},
) =>
	h.span.attrs({
		"data-slot": "trace-line",
		"data-status": options.status,
		class: cn(traceLineStyles, options.className),
	})

export const TraceIcon = <M>(h: Html.H<M>, className?: string) =>
	h.span.attrs({ "data-slot": "trace-icon", "aria-hidden": "true", class: cn(traceIconStyles, className) })

export const TraceTitle = <M>(h: Html.H<M>, className?: string) =>
	h.span.attrs({ "data-slot": "trace-title", class: cn(traceTitleStyles, className) })

export const TraceDescription = <M>(h: Html.H<M>, className?: string) =>
	h.span.attrs({ "data-slot": "trace-description", class: cn(traceDescriptionStyles, className) })

export type TraceCollapsibleOptions<M> = Readonly<{
	isOpen: boolean
	/** The panel's id (`aria-controls`). */
	panelId: string
	onToggle: M
	line: View.Content<M>
	/** The panel body, built only while open (Base UI unmounts a closed panel). */
	content: () => View.Children<M, never>
	contentClassName?: string | undefined
	className?: string | undefined
}>

const PANEL_STYLE = styleText({ "--collapsible-panel-height": "auto", "--collapsible-panel-width": "auto" })

/** A Base UI Collapsible: the trigger line and, while open, its detail panel. The parent owns `isOpen`. */
export const TraceCollapsible = <M>(h: Html.H<M>, options: TraceCollapsibleOptions<M>) =>
	h.div
		.attrs({
			class: cn(traceCollapsibleStyles, options.className),
			"data-open": options.isOpen ? "" : undefined,
			"data-closed": options.isOpen ? undefined : "",
			"data-slot": "trace-collapsible",
		})
		.children(
			h.button
				.attrs({
					"aria-controls": options.isOpen ? options.panelId : undefined,
					"aria-disabled": "false",
					"aria-expanded": options.isOpen ? "true" : "false",
					class: traceCollapsibleTriggerStyles,
					"data-panel-open": options.isOpen ? "" : undefined,
					"data-slot": "trace-collapsible-trigger",
					tabindex: "0",
					type: "button",
				})
				.on("click", options.onToggle)
				.children(
					options.line,
					TraceIcon(h, traceCollapsibleTriggerIconStyles).children(Icon(h, "ChevronRightIcon")),
				),
			options.isOpen &&
				h.div
					.attrs({
						class: collapsiblePanelStyles,
						"data-open": "",
						"data-slot": "trace-collapsible-content",
						id: options.panelId,
						style: PANEL_STYLE,
					})
					.children(
						h.div
							.class(cn(traceCollapsibleContentStyles, options.contentClassName))
							.children(options.content()),
					),
		)
