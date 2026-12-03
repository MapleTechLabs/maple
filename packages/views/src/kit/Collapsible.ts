// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Schema } from "effect"
import { collapsiblePanelStyles } from "../ui/collapsible.styles"
import { styleText } from "./style-text"

// Base UI's `Collapsible` (Effect UI), as `../ui/collapsible`: the trigger and, while open, its
// panel (closed, Base UI renders none). `CollapsibleView` is the controlled face for a parent
// that owns `isOpen`; `Collapsible` owns it, with the trigger and panel as slots.

export type CollapsibleTriggerOptions = Readonly<{
	isOpen: boolean
	panelId?: string | undefined
	className?: string | undefined
}>

/** The trigger alone; chain `.on("click", message)`. The caller renders the root and the panel. */
export const CollapsibleTrigger = <M>(h: Html.H<M>, options: CollapsibleTriggerOptions) =>
	h.button.attrs({
		"aria-controls": options.isOpen ? options.panelId : undefined,
		"aria-disabled": "false",
		"aria-expanded": options.isOpen ? "true" : "false",
		class: options.className,
		"data-panel-open": options.isOpen ? "" : undefined,
		"data-slot": "collapsible-trigger",
		tabindex: "0",
		type: "button",
	})

const PANEL_STYLE = styleText({
	"--collapsible-panel-height": "auto",
	"--collapsible-panel-width": "auto",
	"animation-name": "none",
})

const Panel = <M>(h: Html.H<M>, panelId: string, className: string | undefined) =>
	h.div.attrs({
		class: cn(collapsiblePanelStyles, className),
		"data-open": "",
		"data-slot": "collapsible-panel",
		id: panelId,
		style: PANEL_STYLE,
	})

const Root = <M>(h: Html.H<M>, isOpen: boolean, className?: string) =>
	h.div.attrs({
		class: className,
		"data-open": isOpen ? "" : undefined,
		"data-closed": isOpen ? undefined : "",
		"data-slot": "collapsible",
	})

export type CollapsibleViewOptions<M> = Readonly<{
	isOpen: boolean
	onToggle: M
	panelId: string
	trigger: ReadonlyArray<View.Content<M> | string>
	triggerClassName?: string | undefined
	panelClassName?: string | undefined
	/** The root's classes: a frame around trigger and panel. */
	className?: string | undefined
}>

/** The controlled collapsible: the parent's Model owns `isOpen`, `onToggle` flips it. */
export const CollapsibleView = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: CollapsibleViewOptions<M>,
	panel: C,
) =>
	Root(h, options.isOpen, options.className).children(
		CollapsibleTrigger(h, {
			isOpen: options.isOpen,
			panelId: options.panelId,
			className: options.triggerClassName,
		})
			.on("click", options.onToggle)
			.children(options.trigger),
		options.isOpen && Panel(h, options.panelId, options.panelClassName).children(panel),
	)

export const CollapsibleProps = Schema.Struct({
	panelId: Schema.String,
	/** Open on mount; later changes don't reach the Model. */
	initialOpen: Schema.optional(Schema.Boolean),
	triggerClassName: Schema.optional(Schema.String),
	panelClassName: Schema.optional(Schema.String),
})

export const CollapsibleMessage = UiSchema.TaggedEnum({ ClickedTrigger: {} })

/** What the parent hears when the user opens or closes it. */
export const CollapsibleEvents = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean } })

/** The collapsible that owns its open state: `Collapsible(h, { props: { panelId }, slots: { trigger, panel } })`. */
export const Collapsible = Html.component({
	name: "Collapsible",
	props: CollapsibleProps,
	model: Schema.Struct({ open: Schema.Boolean }),
	message: CollapsibleMessage,
	events: CollapsibleEvents,
	slots: ["trigger", "panel"],
}).make({
	init: ({ props }) => ({ open: props.initialOpen ?? false }),
	update: {
		ClickedTrigger: ($) =>
			$.evolve({ open: !$.model.open }).emit(CollapsibleEvents.Toggled({ open: !$.model.open })),
	},
	view: (h, model) =>
		Root(h, model.open).children(
			CollapsibleTrigger(h, {
				isOpen: model.open,
				panelId: h.props.panelId,
				className: h.props.triggerClassName,
			})
				.on("click", CollapsibleMessage.ClickedTrigger())
				.children(h.slots.trigger),
			model.open && Panel(h, h.props.panelId, h.props.panelClassName).children(h.slots.panel),
		),
})
