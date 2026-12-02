// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The source header's actions (Effect UI), as the Foldkit source page's `view-actions`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView, type MenuItemEntry } from "@maple/views/kit/MenuView"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { deleteConsequences } from "../../../../page/sources/kit/integration"
import { integrationPlatformOf } from "../../../../page/sources/kit/shared"
import { SourceDetailMessage as Msg } from "./messages"
import type { BusyAction } from "./settings-model"

type H = Html.H<Msg>
/** One child of an actions row: a control, a dialog, or a mounted component. */
export type ActionChild = View.Content<Msg, unknown> | null

export const PAUSE_MENU_ID = "source-pause-menu"
/** The pause menu's choices, keyed by the menu item value. */
export const PAUSE_CHOICES = [
	{ value: "1h", label: "For 1 hour", hours: 1 },
	{ value: "24h", label: "For 24 hours", hours: 24 },
	{ value: "resumed", label: "Until resumed", hours: null },
] as const

export type ActionsState = Readonly<{ busy: BusyAction; rollOpen: boolean; deleteOpen: boolean }>

const InlineIcon = (h: H, name: "MediaPauseIcon" | "MediaPlayIcon" | "ArrowPathIcon") =>
	Icon(h, name).attr("data-icon", "inline-start")

const isIntegration = (source: V2Source) => integrationPlatformOf(source) !== null

const Name = (h: H, source: V2Source) =>
	Typography(h, { tone: "foreground", weight: "medium" }).children(source.name)

const PauseMenu = (h: H, state: ActionsState, source: V2Source) =>
	Menu(h, {
		key: PAUSE_MENU_ID,
		props: { id: PAUSE_MENU_ID, align: "end" },
		onEmit: (event) => {
			if (event._tag !== "SelectedItem") return undefined
			const choice = Arr.findFirst(PAUSE_CHOICES, (entry) => entry.value === event.value)
			return choice._tag === "Some" ? Msg.PickedPause({ hours: choice.value.hours }) : undefined
		},
		view: (menu) =>
			MenuView(h, menu, {
				className: "w-72",
				entries: [
					{
						_tag: "Content",
						content: h.div
							.class("space-y-1 px-2 pt-1.5 pb-2")
							.children(
								Typography(h, { size: "xs", weight: "medium", as: "p" }).children(
									"Pause ingestion",
								),
								Typography(h, {
									size: "xs",
									tone: "muted",
									as: "p",
									className: "leading-relaxed",
								}).children(
									isIntegration(source)
										? "Maple keeps collecting, but what it collects is dropped, not stored or billed."
										: "Senders keep getting 200 OK. Data is dropped, not stored or billed.",
								),
							),
					},
					{ _tag: "Separator" },
					{
						_tag: "Group",
						entries: Arr.map(PAUSE_CHOICES, (choice): MenuItemEntry<Msg> => ({
							_tag: "Item",
							value: choice.value,
							label: choice.label,
						})),
					},
				],
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						...withTrigger(
							trigger(
								Button(
									h,
									{
										variant: "outline",
										size: "sm",
										isLoading: state.busy === "pause",
										isDisabled: source.status === "expired",
									},
									[InlineIcon(h, "MediaPauseIcon"), "Pause"],
								),
							),
						),
					),
			}),
	})

/** Resume while paused, the pause menu otherwise. Every source but the default one pauses. */
const PauseControl = (h: H, state: ActionsState, source: V2Source) =>
	source.status === "paused"
		? Button(h, { variant: "outline", size: "sm", isLoading: state.busy === "resume" }, [
				InlineIcon(h, "MediaPlayIcon"),
				"Resume",
			]).on("click", Msg.ClickedResume())
		: PauseMenu(h, state, source)

/** A token source's delete: its senders are refused. */
const TokenDeleteDialog = (h: H, state: ActionsState, source: V2Source) =>
	ConfirmDialog(h, {
		id: "source-delete-dialog",
		open: state.deleteOpen,
		onClose: Msg.ClosedDeleteDialog(),
		title: "Delete source?",
		description: [
			"Senders using ",
			Name(h, source),
			" are rejected within a minute. This cannot be undone.",
		],
		confirmLabel: "Delete source",
		onConfirm: Msg.ConfirmedDelete(),
		isPending: state.busy === "delete",
	})

/** An integration source's delete disconnects its integration; pausing is the reversible choice. */
const IntegrationDeleteDialog = (h: H, state: ActionsState, source: V2Source) =>
	ConfirmDialog(h, {
		id: "source-delete-dialog",
		open: state.deleteOpen,
		onClose: Msg.ClosedDeleteDialog(),
		title: ["Delete ", Name(h, source), "?"],
		description: "This disconnects the integration. To stop it for a while instead, pause it.",
		children: [
			VStack(h, { gap: "1.5", as: "ul", className: "bg-muted rounded-lg p-3 text-xs" }).children(
				...Arr.map(deleteConsequences(source), (line) => h.li.key(line).children(line)),
			),
		],
		confirmLabel: "Disconnect and delete",
		onConfirm: Msg.ConfirmedDelete(),
		isPending: state.busy === "delete",
		// A paused source has nothing to pause instead.
		secondaryAction:
			source.status === "paused"
				? undefined
				: { label: "Pause instead", onClick: Msg.ClickedPauseUntilResumed() },
	})

/** Pause or Resume and Roll token: a token source's actions. Delete is in Settings; its dialog lives here. */
export const SourceActions = (h: H, state: ActionsState, source: V2Source): ReadonlyArray<ActionChild> => [
	PauseControl(h, state, source),
	Button(h, { variant: "outline", size: "sm" }, [InlineIcon(h, "ArrowPathIcon"), "Roll token"]).on(
		"click",
		Msg.ClickedRollToken(),
	),
	ConfirmDialog(h, {
		id: "source-roll-dialog",
		open: state.rollOpen,
		onClose: Msg.ClosedRollDialog(),
		title: "Roll this source's token?",
		description: [
			Name(h, source),
			" gets a new token and keeps its settings. Senders using the old token are rejected within a minute.",
		],
		confirmLabel: "Roll token",
		onConfirm: Msg.ConfirmedRoll(),
		isPending: state.busy === "roll",
	}),
	TokenDeleteDialog(h, state, source),
]

/** Pause or Resume (and Roll token on a token source) drawn locked: no menu, no dialogs mount. */
export const LockedSourceActions = (
	h: H,
	source: V2Source,
	hasRollToken: boolean,
): ReadonlyArray<View.Content<Msg>> => {
	const locked = (children: ReadonlyArray<View.Content<Msg> | string>) =>
		LockedControl(
			h,
			Policy.denialFor("sources:manage").message,
			Button(h, { variant: "outline", size: "sm", isDisabled: true }, children),
		)
	return [
		locked(
			source.status === "paused"
				? [InlineIcon(h, "MediaPlayIcon"), "Resume"]
				: [InlineIcon(h, "MediaPauseIcon"), "Pause"],
		),
		...(hasRollToken ? [locked([InlineIcon(h, "ArrowPathIcon"), "Roll token"])] : []),
	]
}

/** Pause or Resume and the integration's own actions (`connection`); Delete's dialog lives here. */
export const IntegrationActions = (
	h: H,
	state: ActionsState,
	source: V2Source,
	connection: ActionChild,
): ReadonlyArray<ActionChild> => [
	PauseControl(h, state, source),
	connection,
	IntegrationDeleteDialog(h, state, source),
]
