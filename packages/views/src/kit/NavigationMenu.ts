// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, UiSchema, type View } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Duration, Effect, Option, Schema, Stream } from "effect"
import { ChevronDownIcon } from "../ui/control-icons"
import { focusGuards, guardId, rootId, sizePositioner, triggerIdOf, viewportId } from "../ui/navigation-menu"
import {
	navigationMenuContentStyles,
	navigationMenuItemStyles,
	navigationMenuLinkStyles,
	navigationMenuListStyles,
	navigationMenuPopupStyles,
	navigationMenuPositionerStyles,
	navigationMenuStyles,
	navigationMenuTriggerGroupStyles,
	navigationMenuTriggerIconStyles,
	navigationMenuTriggerStyle,
	navigationMenuViewportStyles,
} from "../ui/navigation-menu.styles"
import { popupId, portalId } from "../ui/overlay/popup-state"
import { Align, positionDefaults, Side } from "../ui/overlay/position"
import { SR_ONLY_STYLE } from "../ui/overlay/transition"
import { IconTree } from "./Icon"
import { type Content, FocusGuard } from "./MenuView"
import {
	closeTransition,
	initTransition,
	isMounted,
	openTransition,
	PopupTransition,
	paintedTransition,
	settledTransition,
	startedTransition,
	stateAttributes,
	waitForPaint,
	waitForSettle,
} from "./popup-transition"
import { styleText } from "./style-text"
import { anchoredTopLayer } from "./top-layer"

// Base UI `NavigationMenu` (Effect UI), as `../ui/navigation-menu` behaves and draws it: a trigger
// opens its content in one shared popup below the list (offset 8, start-aligned) on click, or after
// the pointer rests on it (50 ms); leaving trigger and popup closes it after 50 ms, as do Escape
// (focus back on the trigger) and a press outside.

export { rootId, triggerIdOf } from "../ui/navigation-menu"

export const NavigationMenuProps = Schema.Struct({
	id: Schema.String,
	/** The positioner's alignment. */
	align: Schema.optional(Align),
	/** `defaultValue`: the item open on mount. */
	initialValue: Schema.optional(Schema.String),
})

export const NavigationMenuModel = Schema.Struct({
	...PopupTransition,
	side: Side,
	align: Align,
	/** The open item's value; kept while the popup plays its exit. */
	value: Schema.NullOr(Schema.String),
	hoverGeneration: Schema.Finite,
})
export type NavigationMenuModel = typeof NavigationMenuModel.Type

export const NavigationMenuMessage = UiSchema.TaggedEnum({
	ClickedTrigger: { value: Schema.String },
	EnteredTrigger: { value: Schema.String },
	LeftTrigger: {},
	EnteredPopup: {},
	LeftPopup: {},
	ElapsedHoverDelay: { generation: Schema.Finite, value: Schema.NullOr(Schema.String) },
	PressedEscape: {},
	PressedOutside: {},
	/** Tab past the popup's last link: focus moves on to what follows the trigger. */
	TabbedOut: {},
	ChangedPlacement: { side: Side, align: Align },
	PaintedPopup: { generation: Schema.Finite },
	SettledPopup: { generation: Schema.Finite },
})
export type NavigationMenuMessage = typeof NavigationMenuMessage.Type

const HOVER_DELAY = Duration.millis(50)

/** The hover delay towards `value` (null closes); a newer pointer move drops it. */
export const WaitHoverDelay = Command.make(
	"WaitNavigationHoverDelay",
	{ args: { generation: Schema.Finite, value: Schema.NullOr(Schema.String) } },
	(args) => Effect.sleep(HOVER_DELAY).pipe(Effect.as(NavigationMenuMessage.ElapsedHoverDelay(args))),
)

export const NavigationPopupRef = Html.ref("NavigationMenu.popup", "nav")
const TriggerNode = Html.ref("NavigationMenu.trigger", "button")

const silent = () => Component.noop

type Step = Readonly<{
	model: NavigationMenuModel
	commands: ReadonlyArray<Command.Command<NavigationMenuMessage | Component.Noop>>
}>

const step = (model: NavigationMenuModel, commands: Step["commands"] = []): Step => ({ model, commands })

const withTransition = (before: NavigationMenuModel, next: Step): Step =>
	startedTransition(before, next.model)
		? {
				...next,
				commands: [
					...next.commands,
					waitForPaint(next.model.transitionGeneration, (generation) =>
						NavigationMenuMessage.PaintedPopup({ generation }),
					),
				],
			}
		: next

const bumped = (model: NavigationMenuModel): NavigationMenuModel => ({
	...model,
	hoverGeneration: model.hoverGeneration + 1,
})

const schedule = (model: NavigationMenuModel, value: string | null): Step => {
	const generation = model.hoverGeneration + 1
	return step({ ...model, hoverGeneration: generation }, [WaitHoverDelay.make({ generation, value })])
}

/** Opens `value`, or switches the open popup's content to it. */
const show = (model: NavigationMenuModel, value: string): Step =>
	model.isOpen
		? step({ ...bumped(model), value })
		: withTransition(model, step(openTransition({ ...bumped(model), value })))

const close = (model: NavigationMenuModel): Step =>
	withTransition(model, step(closeTransition(bumped(model))))

const transitionStep = (model: NavigationMenuModel, next: NavigationMenuModel): Step =>
	next.transition === model.transition
		? step(next)
		: next.transition === "EnterAnimating" || next.transition === "LeaveAnimating"
			? step(next, [
					waitForSettle(NavigationPopupRef, next.transitionGeneration, (generation) =>
						NavigationMenuMessage.SettledPopup({ generation }),
					),
				])
			: step(next)

/** The update as plain data, from the Model before a message to the Model and Commands after. */
export const navigationMenuStep = (model: NavigationMenuModel, message: NavigationMenuMessage): Step =>
	NavigationMenuMessage.match(message, {
		ClickedTrigger: ({ value }) =>
			model.isOpen && model.value === value ? close(model) : show(model, value),
		EnteredTrigger: ({ value }) =>
			model.isOpen && model.value === value ? step(bumped(model)) : schedule(model, value),
		LeftTrigger: () => (model.isOpen ? schedule(model, null) : step(bumped(model))),
		EnteredPopup: () => step(bumped(model)),
		LeftPopup: () => schedule(model, null),
		ElapsedHoverDelay: ({ generation, value }) =>
			generation !== model.hoverGeneration
				? step(model)
				: value === null
					? close(model)
					: show(model, value),
		PressedEscape: () => {
			const closed = close(model)
			return model.value === null
				? closed
				: {
						...closed,
						commands: [
							...closed.commands,
							HtmlCommand.focus(TriggerNode.at(model.value), silent),
						],
					}
		},
		PressedOutside: () => close(model),
		TabbedOut: () => close(model),
		ChangedPlacement: ({ side, align }) => step({ ...model, side, align }),
		PaintedPopup: ({ generation }) => transitionStep(model, paintedTransition(model, generation)),
		SettledPopup: ({ generation }) => step(settledTransition(model, generation)),
	})

/** Top layer, placement under the open trigger, presses outside the menu, and Base UI's focus guards. */
export const MountNavigationMenu = Mount.makeStream(
	"MountNavigationMenu",
	{ args: { id: Schema.String, value: Schema.String, align: Align } },
	(element: Element, { id, value, align }) =>
		anchoredTopLayer(element, {
			positionerSelector: ":scope > [role=presentation]",
			popupSelector: `#${CSS.escape(popupId(id))}`,
			config: {
				...positionDefaults,
				anchor: { _tag: "Element", id: triggerIdOf(id, value) },
				side: "bottom",
				align,
				sideOffset: 8,
				adaptiveOrigin: true,
			},
			insideSelectors: [`#${CSS.escape(rootId(id))}`],
			markOutside: Option.none(),
			lockScroll: false,
			focus: Option.none(),
			afterPlace: sizePositioner,
		}).pipe(
			Stream.filter((event) => event._tag !== "Mounted"),
			Stream.map((event): NavigationMenuMessage =>
				event._tag === "Placed"
					? NavigationMenuMessage.ChangedPlacement({
							side: event.placed.side,
							align: event.placed.align,
						})
					: NavigationMenuMessage.PressedOutside(),
			),
			Stream.merge(focusGuards(id, value).pipe(Stream.map(() => NavigationMenuMessage.TabbedOut()))),
		),
)

const NavigationMenuDef = Html.component({
	name: "NavigationMenu",
	props: NavigationMenuProps,
	model: NavigationMenuModel,
	message: NavigationMenuMessage,
})

const onEscape = ({ key }: { readonly key: string }) =>
	key === "Escape" ? NavigationMenuMessage.PressedEscape() : undefined

/** The navigation menu's behaviour; `NavigationMenuView` draws Base UI's list and popup from its parts. */
export const NavigationMenu = NavigationMenuDef.make({
	init: ($) => ({
		...initTransition($.props.initialValue !== undefined),
		side: "bottom",
		align: "start",
		value: $.props.initialValue ?? null,
		hoverGeneration: 0,
	}),
	update: ($, message) => {
		const next = navigationMenuStep($.model, message)
		return $.set(next.model).run(...next.commands)
	},
	parts: (p, model) => ({
		id: p.props.id,
		model,
		/** The open item's value while its popup is rendered. */
		shownValue: isMounted(model) ? model.value : null,
		trigger: p.part("button", (b, value: string) =>
			b
				.ref(TriggerNode.at(value))
				.on("click", NavigationMenuMessage.ClickedTrigger({ value }))
				.on("pointerenter", NavigationMenuMessage.EnteredTrigger({ value }))
				.on("pointerleave", NavigationMenuMessage.LeftTrigger())
				.on("keydown", onEscape, { preventDefault: true }),
		),
		portal: p.part("div", (b, value: string) =>
			b.onMount(MountNavigationMenu({ id: p.props.id, value, align: p.props.align ?? "start" })),
		),
		popup: p.part("nav", (b) =>
			b
				.ref(NavigationPopupRef)
				.on("pointerenter", NavigationMenuMessage.EnteredPopup())
				.on("pointerleave", NavigationMenuMessage.LeftPopup())
				.on("keydown", onEscape, { preventDefault: true }),
		),
	}),
})

export type NavigationMenuParts = Component.Headless.Parts<typeof NavigationMenu>

export type NavigationMenuItem<M> =
	| Readonly<{
			_tag: "Trigger"
			value: string
			label: string
			content: ReadonlyArray<Content<M>>
			/** `<NavigationMenuTrigger className>` and `<NavigationMenuContent className>`. */
			className?: string | undefined
			contentClassName?: string | undefined
	  }>
	| Readonly<{ _tag: "Link"; label: string; href: string }>
	/** `<NavigationMenuItem>` around the caller's own children (a plain anchor). */
	| Readonly<{ _tag: "Item"; content: ReadonlyArray<Content<M>> }>

type TriggerItem<M> = Extract<NavigationMenuItem<M>, { _tag: "Trigger" }>

/** A link inside a navigation menu's popup. */
export const NavigationMenuLink = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ href: string; className?: string | undefined }>,
	children: C,
) =>
	h.a
		.attrs({
			class: cn(navigationMenuLinkStyles, options.className),
			"data-slot": "navigation-menu-link",
			href: options.href,
		})
		.children(children)

const Trigger = <M>(
	h: Html.H<M>,
	nav: NavigationMenuParts,
	item: TriggerItem<M>,
): ReadonlyArray<Content<M>> => {
	const { id, model } = nav
	const isOpen = model.isOpen && model.value === item.value
	const button = nav
		.trigger(h.button, item.value)
		.key("trigger")
		.attrs({
			"aria-controls": isOpen ? popupId(id) : undefined,
			"aria-disabled": "false",
			"aria-expanded": `${isOpen}`,
			class: cn(navigationMenuTriggerStyle(), navigationMenuTriggerGroupStyles, item.className),
			"data-base-ui-navigation-menu-trigger": "",
			"data-popup-open": isOpen ? "" : undefined,
			"data-pressed": isOpen ? "" : undefined,
			"data-slot": "navigation-menu-trigger",
			id: triggerIdOf(id, item.value),
			tabindex: "0",
			type: "button",
		})
		.children(
			item.label,
			" ",
			IconTree(h, ChevronDownIcon, "ChevronDownIcon", {
				className: navigationMenuTriggerIconStyles,
			}).attrs({
				"stroke-width": "2",
				"aria-hidden": "true",
			}),
		)
	if (!isOpen) return [button]
	return [
		button,
		FocusGuard(h, undefined).key("guard-before").attr("id", guardId(id, "before")),
		h.span.key("owner").attrs({
			"aria-owns": viewportId(id),
			style: styleText({
				clipPath: SR_ONLY_STYLE.clipPath,
				position: "fixed",
				top: "0px",
				left: "0px",
			}),
		}),
		FocusGuard(h, undefined).key("guard-after").attr("id", guardId(id, "after")),
	]
}

const Portal = <M>(
	h: Html.H<M>,
	nav: NavigationMenuParts,
	items: ReadonlyArray<NavigationMenuItem<M>>,
	value: string,
) => {
	const { id, model } = nav
	const state = stateAttributes(model)
	const placement = { "data-align": model.align, ...state, "data-side": model.side }
	const open = Arr.findFirst(
		items,
		(item): item is TriggerItem<M> => item._tag === "Trigger" && item.value === value,
	)
	const content = Option.match(open, { onNone: () => [], onSome: (item) => item.content })
	const contentClassName = Option.match(open, {
		onNone: () => undefined,
		onSome: (item) => item.contentClassName,
	})
	return (
		nav
			.portal(h.div, value)
			// Keyed by the open item, so switching items re-anchors the Mount to the new trigger.
			.key(`${portalId(id)}-${value}`)
			.attrs({ "data-base-ui-portal": "", id: portalId(id) })
			.children(
				h.div
					.attrs({
						class: cn(navigationMenuPositionerStyles),
						"data-align": model.align,
						"data-instant": "",
						...state,
						"data-side": model.side,
						role: "presentation",
					})
					.children(
						nav
							.popup(h.nav)
							.attrs({
								class: navigationMenuPopupStyles,
								...placement,
								id: popupId(id),
								style: styleText({ "--popup-width": "auto", "--popup-height": "auto" }),
								tabindex: "-1",
							})
							.children(
								FocusGuard(h, undefined).attr("id", guardId(id, "popup-start")),
								h.div
									.attrs({ class: navigationMenuViewportStyles, id: viewportId(id) })
									.children(
										h.div
											.attrs({
												class: cn(navigationMenuContentStyles, contentClassName),
												...state,
												"data-slot": "navigation-menu-content",
											})
											.children(content),
									),
								FocusGuard(h, undefined).attr("id", guardId(id, "popup-end")),
							),
					),
			)
	)
}

export type NavigationMenuViewOptions<M> = Readonly<{
	items: ReadonlyArray<NavigationMenuItem<M>>
	className?: string | undefined
}>

/** The menu's list of triggers and links, and the shared popup of the open item. */
export const NavigationMenuView = <M>(
	h: Html.H<M>,
	nav: NavigationMenuParts,
	options: NavigationMenuViewOptions<M>,
) => {
	const openAttribute = { "data-open": nav.model.isOpen ? "" : undefined }
	return h.nav
		.attrs({
			class: cn(navigationMenuStyles, options.className),
			...openAttribute,
			"data-slot": "navigation-menu",
			id: rootId(nav.id),
		})
		.children(
			h.ul
				.attrs({
					class: cn(navigationMenuListStyles),
					...openAttribute,
					"data-slot": "navigation-menu-list",
				})
				.children(
					Arr.map(options.items, (item) =>
						h.li
							.attrs({
								class: cn(navigationMenuItemStyles),
								"data-slot": "navigation-menu-item",
							})
							.children(
								item._tag === "Trigger"
									? Trigger(h, nav, item)
									: item._tag === "Item"
										? item.content
										: [NavigationMenuLink(h, { href: item.href }, [item.label])],
							),
					),
				),
			nav.shownValue !== null && Portal(h, nav, options.items, nav.shownValue),
		)
}
