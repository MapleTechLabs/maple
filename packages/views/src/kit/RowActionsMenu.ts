// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { rowActionsMenuContentStyles, rowActionsMenuIconStyles } from "./row-actions-menu.styles"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "./Button"
import { Icon } from "./Icon"
import { Menu, type MenuEvents } from "./Menu"
import { type MenuEntry, MenuView } from "./MenuView"

// A row's overflow menu of actions (Effect UI), drawn as `../ui/row-actions-menu` draws it.

export type RowActionsMenuOptions<M> = Readonly<{
	/** The menu's key among its parent's menus (a row id), and the ids its parts derive from. */
	key: string
	id: string
	entries: ReadonlyArray<MenuEntry<M>>
	/** What a pick tells the parent. */
	onEmit: (event: MenuEvents) => M | undefined
	/** Trigger aria-label. */
	label?: string | undefined
	align?: "start" | "center" | "end" | undefined
	className?: string | undefined
	/** The popup's width, for entries longer than a row action. */
	contentClassName?: string | undefined
	/** Starts open (a lab state). */
	initialOpen?: boolean | undefined
}>

/** The kebab menu at the end of a row: one trigger size, one icon size. */
export const RowActionsMenu = <M>(h: Html.H<M>, options: RowActionsMenuOptions<M>) =>
	Menu(h, {
		key: options.key,
		props: { id: options.id, align: options.align ?? "end", initialOpen: options.initialOpen },
		onEmit: options.onEmit,
		view: (menu) =>
			MenuView(h, menu, {
				entries: options.entries,
				className: cn(rowActionsMenuContentStyles, options.contentClassName),
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						withTrigger(
							trigger(
								Button(
									h,
									{
										size: "icon-sm",
										variant: "ghost",
										className: options.className,
										slot: "row-actions-trigger",
									},
									[Icon(h, "DotsVerticalIcon", { className: rowActionsMenuIconStyles })],
								),
							).attr("aria-label", options.label ?? "More actions"),
						),
					),
			}),
	})
