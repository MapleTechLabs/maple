// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"

// `page/kit/pick-chips` (Effect UI), same markup: `PickList` for a sentence, where the picks sit
// inline on the sentence's own line. The "Add" menu is a component; a pick comes back through `onPick`.

/** One picked chip: its media (a logo, an avatar, an icon), its name and how to remove it. */
export type PickedChip<M> = Readonly<{
	key: string
	label: string
	media: View.Content<M>
	/** A muted note after the name ("Ben Brook on call"). */
	detail?: string | undefined
	/** Something to check about a pick that still stands: a warning mark after the name, this as its tooltip. */
	warning?: string | undefined
	removeLabel: string
	/** The remove button's id, for a form that moves focus to it when the chip before it goes. */
	removeId?: string | undefined
	onRemove: M
}>

const Chip = <M>(h: Html.H<M>, entry: PickedChip<M>, canEdit: boolean, isDisabled: boolean) =>
	HStack(h, {
		gap: "1.5",
		inline: true,
		as: "span",
		className: `h-7 max-w-full rounded-md border border-border bg-surface-sunken pl-1.5 ${canEdit ? "pr-1" : "pr-2"}`,
	})
		.key(entry.key)
		.children(
			entry.media,
			Typography(h, { size: "sm", truncate: true }).children(entry.label),
			entry.warning !== undefined && InfoHint(h, entry.warning, { variant: "warning" }),
			entry.detail !== undefined &&
				Typography(h, {
					size: "xs",
					tone: "muted",
					className: "hidden whitespace-nowrap sm:inline",
				}).children(entry.detail),
			canEdit &&
				Button(h, { variant: "ghost", size: "icon-2xs", isDisabled }, [Icon(h, "XmarkIcon")])
					.attrs({ id: entry.removeId, "aria-label": entry.removeLabel })
					.on("click", entry.onRemove),
		)

export type PickChipsOptions<M> = Readonly<{
	/** The menu's id (`<id>-trigger`...) and its key among the parent's menus. */
	menuId: string
	entries: ReadonlyArray<PickedChip<M>>
	addEntries: ReadonlyArray<MenuEntry<M>>
	onPick: (value: string) => M
	/** The add button's text while nothing is picked; after that it reads "Add". */
	addLabel: string
	/** The add button's accessible name, when a form shows several pickers ("... to step 2"). */
	addAriaLabel?: string | undefined
	/** A save in flight: the picks show, but nothing can be removed or added. */
	isDisabled?: boolean | undefined
	/** A viewer who cannot edit: the picks alone, and `emptyText` when there are none. */
	isReadOnly?: boolean | undefined
	emptyText: string
}>

/**
 * What a form has picked as removable chips, then an "Add" chip that opens a menu of the rest;
 * the chips and the button go inline on the caller's own wrapping line.
 */
export const PickChips = <M>(h: Html.H<M>, options: PickChipsOptions<M>) => {
	const isDisabled = options.isDisabled ?? false
	const canEdit = !(options.isReadOnly ?? false)
	return [
		...Arr.map(options.entries, (entry) => Chip(h, entry, canEdit, isDisabled)),
		canEdit
			? Menu(h, {
					key: options.menuId,
					props: { id: options.menuId, align: "start" },
					onEmit: (event) =>
						event._tag === "SelectedItem" ? options.onPick(event.value) : undefined,
					view: (menu) =>
						MenuView(h, menu, {
							entries: options.addEntries,
							className: "w-72",
							toView: ({ trigger, withTrigger }) =>
								h.span
									.class("contents")
									.children(
										withTrigger(
											trigger(
												Button(h, { variant: "dashed", size: "xs", isDisabled }, [
													Icon(h, "PlusIcon"),
													options.entries.length === 0 ? options.addLabel : "Add",
												]),
											).attr("aria-label", options.addAriaLabel ?? options.addLabel),
										),
									),
						}),
				})
			: options.entries.length === 0 &&
				Typography(h, { size: "sm", tone: "muted" }).children(options.emptyText),
	]
}
