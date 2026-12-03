// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { APP } from "@/app"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Kbd, KbdGroup } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	displayAlternates,
	type Platform,
	SHORTCUT_GROUPS,
	SHORTCUTS,
	type ShortcutDef,
} from "../root/shell/shortcuts"

// The keyboard shortcuts dialog (Effect UI), as `shell/palette/shortcuts-view`: every shortcut by group, with
// the keys this platform shows. The root holds `open` and hears the close.

export const SHORTCUTS_DIALOG_ID = "keyboard-shortcuts"

const Row = <M>(h: Html.H<M>, def: ShortcutDef, platform: Platform) =>
	HStack(h, { gap: "4", align: "center", justify: "between", className: "py-1.5" }).children(
		Typography(h, { size: "sm" }).children(def.label),
		HStack(h, { gap: "1.5", as: "span", className: "shrink-0" }).children(
			...Arr.flatMap(displayAlternates(def, platform), (tokens, index) => [
				index > 0 && Typography(h, { size: "xs", tone: "muted" }).children("or"),
				KbdGroup(h).children(...Arr.map(tokens, (token) => Kbd(h).children(token))),
			]),
		),
	)

const Groups = <M>(h: Html.H<M>, platform: Platform) =>
	Arr.flatMap(SHORTCUT_GROUPS, (group) => {
		const defs = Arr.filter(SHORTCUTS, (def) => def.group === group)
		return defs.length === 0
			? []
			: [
					h.div.children(
						Eyebrow(h, { variant: "label", className: "mb-1", as: "h3" }, [group]),
						h.div
							.class("divide-y divide-border-subtle")
							.children(...Arr.map(defs, (def) => Row(h, def, platform))),
					),
				]
	})

export type ShortcutsInputs<M> = Readonly<{ open: boolean; platform: Platform; onClose: M }>

export const ShortcutsDialog = <M>(h: Html.H<M>, inputs: ShortcutsInputs<M>) =>
	Dialog(h, {
		key: SHORTCUTS_DIALOG_ID,
		props: { id: SHORTCUTS_DIALOG_ID, kind: "dialog", open: inputs.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? inputs.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { hasDescription: true })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", SHORTCUTS_DIALOG_ID).children("Keyboard shortcuts"),
					DialogDescription(h, "dialog", SHORTCUTS_DIALOG_ID).children(
						`Available across ${APP.name}. Press ? anywhere to open this list.`,
					),
				),
				DialogPanel(h, "dialog", SHORTCUTS_DIALOG_ID, { isMeasured: true }).children(
					h.div.class("space-y-4").children(...Groups(h, inputs.platform)),
				),
			) ?? h.text(""),
	})
