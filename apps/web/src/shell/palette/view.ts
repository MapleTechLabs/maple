import { Mount } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Combobox from "@maple/views/ui/combobox"
import {
	type CommandGroup,
	commandEmpty,
	commandFooter,
	commandHiddenInput,
	commandHints,
	commandInput,
	commandList,
	MeasureCommandList,
} from "@maple/views/ui/command"
import type * as Dialog from "@maple/views/ui/dialog"
import { view as dialogView } from "@maple/views/ui/dialog-view"
import { icon } from "@maple/views/ui/icon"
import { manifestGlyph } from "@maple/views/ui/manifest-glyph"
import { serviceDot } from "@maple/views/ui/values"
import type { NavAudience } from "../nav"
import { type Glyph, groupEntries, type PaletteEntry } from "./entries"
import { Message, type Model } from "./model"
import { type Context, shownEntries } from "./update"
import { hstackClass } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"

/**
 * Layout-free wrapper: group labels take the sidebar's group label style, and a short scroll
 * fade keeps the last visible row from reading as disabled.
 */
const PALETTE_LIST_CLASS =
	"contents [&_[data-slot=command-group-label]]:text-xs [&_[data-slot=command-group-label]]:font-medium [&_[data-slot=scroll-area-viewport]]:[--fade-size:0.5rem]"

// The command palette's popup: the input, the grouped entries (or "No results"), the footer hints.

export type ViewInputs = Readonly<{
	context: Context
	visibleFlagged: ReadonlyArray<string>
	audience: NavAudience
}>

const GLYPH_CLASS = "shrink-0 text-muted-foreground in-data-highlighted:text-foreground"

const glyph = <M>(h: HtmlBuilder<M>, value: Glyph): Html => {
	switch (value._tag) {
		case "Icon":
			return icon(h, value.name, { size: 16, className: GLYPH_CLASS })
		case "Manifest":
			return manifestGlyph(h, value.icon, 16, { className: GLYPH_CLASS, monochrome: true })
		case "Service":
			return serviceDot(h, { serviceName: value.serviceName })
	}
}

const groupsOf = <M>(h: HtmlBuilder<M>, entries: ReadonlyArray<PaletteEntry>): ReadonlyArray<CommandGroup> =>
	Arr.map(groupEntries(entries), (section) => ({
		label: section.group,
		items: Arr.map(section.entries, (entry) => ({
			title: entry.title,
			value: entry.id,
			leading: glyph(h, entry.glyph),
			...(entry.shortcut !== undefined && { shortcut: entry.shortcut }),
			...(entry.target._tag === "Href" && { href: entry.target.href }),
		})),
	}))

/** `CommandEmpty`: `No results for “{query}”`, the query its own text run. */
const empty = <M>(h: HtmlBuilder<M>, query: string): Html =>
	commandEmpty(h, {}, ["No results for “", query, "”"])

const PLACEHOLDER = "Search pages, dashboards, actions…"

/** The palette's dialog portal, placed by the shell's overlay layer. */
export const paletteView = <M>(
	h: HtmlBuilder<M>,
	model: Model,
	inputs: ViewInputs,
	toMessage: (message: Message) => M,
): Html => {
	const toList = (message: Combobox.Message) =>
		toMessage(
			message._tag === "PressedInputKey" && message.key === "Enter"
				? Message.PressedEnter({ visibleFlagged: inputs.visibleFlagged, audience: inputs.audience })
				: Message.GotListMessage({ message }),
		)
	const shown = shownEntries(model, inputs.context, inputs.visibleFlagged, inputs.audience)
	const groups = groupsOf(h, shown.entries)
	return h.submodel({
		slotId: "command-palette",
		model: model.dialog,
		view: dialogView,
		viewInputs: {
			hasTrigger: false,
			ariaLabel: "Command palette",
			toView: ({ portal }) => portal,
			toContent: () => [
				commandInput(
					h,
					model.list,
					{ placeholder: PLACEHOLDER, groups, hasDismissButton: true, isUnfiltered: true },
					toList,
				),
				h.div(
					[h.Class(PALETTE_LIST_CLASS)],
					[
						commandList(h, model.list, groups, toList, {
							isUnfiltered: true,
							itemClassName: hstackClass({ gap: "2" }),
							onClickItem: (id) => toMessage(Message.ClickedEntry({ id })),
							...(shown.isSearch && { empty: empty(h, model.list.inputValue) }),
							viewportAttributes: [
								h.OnMount(
									Mount.mapMessage(MeasureCommandList(), () =>
										toMessage(Message.CompletedMeasureList()),
									),
								),
							],
							hasMeasuredScrollbar: true,
						}),
					],
				),
				commandFooter(h, commandHints(h)),
				commandHiddenInput(h, model.list),
			],
		},
		toParentMessage: (message: Dialog.Message) => toMessage(Message.GotDialogMessage({ message })),
	})
}
