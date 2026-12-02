// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One tier's destinations, and the "Add destination" menu of existing and new ones. */
import type { AlertDestinationDocument, AlertDestinationId, AlertDestinationType } from "@maple/domain/http"
import type { V2ChatConnector } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, type MenuItemEntry, MenuView } from "@maple/views/kit/MenuView"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import { destinationTarget } from "./derive"
import type { Tier } from "./form"
import { waitingFor } from "../../../../page/alerts/shared/chat-connect"
import { destinationProvider, destinationTypesFor } from "../../../../page/alerts/shared/providers"
import { denialReason } from "../../../../page/kit/session-grants"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { RuleEditorMessage as Msg } from "./messages"
import type { EditorView, H } from "./view-state"

/** A tier's Add destination menu. */
export const menuIdOf = (tier: Tier): string => `alert-rule-add-destination-${tier}`

/** A destination's mark, the monogram once its image failed. */
const Logo = (
	h: H,
	v: EditorView,
	type: AlertDestinationType,
	chatConnector: string | undefined,
	className: string,
	hasErrorHandler = false,
) =>
	ProviderLogo(h, {
		type,
		size: 30,
		isBare: true,
		className,
		isLogoBroken: v.model.brokenLogos.includes(type),
		chatConnector,
		onLogoError: hasErrorHandler ? Msg.FailedLoadProviderLogo({ type }) : undefined,
	})

/** A viewer without `permission` sees the entries disabled, with who can as their tooltip. */
const gated = (
	v: EditorView,
	permission: Policy.Permission,
	entries: ReadonlyArray<MenuEntry<Msg>>,
): ReadonlyArray<MenuEntry<Msg>> =>
	Policy.can(v.grants, permission)
		? entries
		: Arr.map(entries, (entry): MenuEntry<Msg> =>
				entry._tag === "Item"
					? { ...entry, isDisabled: true, tooltip: { content: [denialReason(permission)] } }
					: entry,
			)

const SelectedRow = (h: H, v: EditorView, tier: Tier, destination: AlertDestinationDocument) => {
	const { primary, secondary } = destinationTarget(destination)
	const paused =
		destination.disabledAt !== null
			? "Paused after repeated delivery failures"
			: destination.enabled
				? null
				: "Paused"
	return HStack(h, { gap: "2.5", align: "center", className: "px-3 py-2" }).children(
		Logo(h, v, destination.type, destination.chatConnector ?? undefined, "flex shrink-0", true),
		MiddleTruncate(h, {
			text: primary,
			tail: 16,
			className: typographyClass({ size: "sm", weight: "medium" }),
		}),
		Typography(h, { size: "xs", tone: "muted", truncate: true, className: "min-w-0 flex-1" }).children(
			...(paused === null ? [] : [Typography(h, { tone: "error" }).children(paused, " · ")]),
			secondary,
		),
		IconButton(
			h,
			{ label: `Stop notifying ${primary}`, variant: "ghost-muted", className: "-my-1 shrink-0" },
			[Icon(h, "XmarkIcon")],
		).on("click", Msg.ClickedRemoveDestination({ tier, id: destination.id })),
	)
}

const UnresolvedRow = (h: H, tier: Tier, id: AlertDestinationId) =>
	HStack(h, { gap: "2.5", align: "center", className: "px-3 py-2" }).children(
		h.span
			.class("min-w-0 flex-1 truncate text-sm text-muted-foreground")
			.children("Destination unavailable"),
		IconButton(
			h,
			{
				label: "Stop notifying this unavailable destination",
				variant: "ghost-muted",
				className: "-my-1 shrink-0",
			},
			[Icon(h, "XmarkIcon")],
		).on("click", Msg.ClickedRemoveDestination({ tier, id })),
	)

/** The menu's entries: existing destinations, then new ones per linked workspace and provider. */
const menuEntries = (
	h: H,
	v: EditorView,
	available: ReadonlyArray<AlertDestinationDocument>,
	connectors: ReadonlyArray<V2ChatConnector>,
	newTypes: ReadonlyArray<AlertDestinationType>,
): ReadonlyArray<MenuEntry<Msg>> => {
	const existing: ReadonlyArray<MenuEntry<Msg>> =
		available.length === 0
			? []
			: [
					{
						_tag: "Group",
						label: "Existing",
						entries: Arr.map(available, (destination): MenuEntry<Msg> => {
							const { primary, secondary } = destinationTarget(destination)
							return {
								_tag: "Item",
								value: `existing:${destination.id}`,
								label: primary,
								content: [
									Logo(
										h,
										v,
										destination.type,
										destination.chatConnector ?? undefined,
										"flex shrink-0",
									),
									MiddleTruncate(h, { text: primary, tail: 16, className: "flex-1" }),
									h.span
										.class("max-w-24 shrink-0 truncate text-xs text-muted-foreground")
										.children(secondary),
								],
							}
						}),
					},
				]
	const chat = Arr.flatMap(connectors, (connector): ReadonlyArray<MenuEntry<Msg>> => {
		const mark = () => Logo(h, v, "chat", connector.id, "flex shrink-0")
		if (connector.workspaces.length > 0)
			return Arr.map(connector.workspaces, (workspace) => ({
				_tag: "Item" as const,
				value: `chat:${connector.id}:${workspace.id}`,
				label: connector.name,
				content: [
					mark(),
					h.span.class("flex-1").children(connector.name),
					...(connector.workspaces.length > 1
						? [
								h.span
									.class("max-w-28 truncate text-xs text-muted-foreground")
									.children(workspace.name),
							]
						: []),
				],
			}))
		if (!connector.available || connector.id === "discord") return []
		// Connecting installs the workspace, which needs `integrations:manage` too.
		return gated(v, "integrations:manage", [
			{
				_tag: "Item",
				value: `connect:${connector.id}`,
				label: connector.name,
				content: [
					mark(),
					h.span.class("flex-1").children(connector.name),
					Typography(h, { size: "xs", tone: "muted" }).children("Connect"),
				],
			},
		])
	})
	const created: ReadonlyArray<MenuItemEntry<Msg>> = Arr.map(newTypes, (type) => ({
		_tag: "Item",
		value: `type:${type}`,
		label: destinationProvider(type).label,
		content: [Logo(h, v, type, undefined, "flex shrink-0"), destinationProvider(type).label],
	}))
	return [
		...existing,
		...(available.length > 0 ? [{ _tag: "Separator" as const }] : []),
		// New destinations need `alerts:manage`; a viewer without it sees them disabled with who can.
		{
			_tag: "Group",
			label: "New destination",
			entries: gated(v, "alerts:manage", [...chat, ...created]),
		},
	]
}

/** The trigger row: "Add destination" and the marks of where alerts can go. */
const AddMenu = (h: H, v: EditorView, tier: Tier, available: ReadonlyArray<AlertDestinationDocument>) => {
	const connectors = v.connectors
	const isDiscordLinked = Arr.some(connectors, (c) => c.id === "discord" && c.workspaces.length > 0)
	const newTypes = destinationTypesFor(isDiscordLinked)
	const previewChat = Arr.filter(
		connectors,
		(c) => c.workspaces.length > 0 || (c.available && c.id !== "discord"),
	)
	const menuId = menuIdOf(tier)
	const waitingId = v.model.chatConnectMenuId === menuId ? waitingFor(v.model.chatConnect) : null
	const waiting = Arr.findFirst(connectors, (c) => c.id === waitingId)
	return Menu(h, {
		key: menuId,
		props: { id: menuId, align: "start" },
		onEmit: (event) =>
			event._tag === "SelectedItem"
				? Msg.PickedDestinationEntry({ tier, value: event.value })
				: undefined,
		view: (menu) =>
			MenuView(h, menu, {
				entries: menuEntries(h, v, available, connectors, newTypes),
				className: "w-72",
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						...withTrigger(
							trigger(
								Pressable(h, {
									className: cn(
										"flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground",
										// Open, the menu's focus guards follow the trigger, so the panel's divider lands on it.
										menu.isOpen && "border-b border-border-subtle",
									),
								})
									.attr("data-slot", "dropdown-menu-trigger")
									.children(
										Icon(h, "PlusIcon", { size: 14 }),
										Option.match(waiting, {
											onNone: () => "Add destination",
											onSome: (connector) =>
												`Finish connecting ${connector.name} in the other window…`,
										}),
										HStack(h, {
											gap: "1.5",
											align: "center",
											as: "span",
											className: "ml-auto",
										})
											.attr("aria-hidden", "true")
											.children(
												...Arr.map(previewChat, (connector) =>
													Logo(h, v, "chat", connector.id, "flex", true),
												),
												...Arr.map(newTypes.slice(0, 5), (type) =>
													Logo(h, v, type, undefined, "flex", true),
												),
											),
									),
							),
						),
					),
			}),
	})
}

/** One tier's destinations, plus the menu that adds an existing or new one. */
export const DestinationList = (
	h: H,
	v: EditorView,
	tier: Tier,
	ids: ReadonlyArray<AlertDestinationId>,
	/** What the empty list says: who the tier still reaches (a chain, the warning destinations). */
	emptyText: string,
) => {
	const destinations = v.destinations
	const selected = Arr.filter(destinations, (d) => ids.includes(d.id))
	const available = Arr.filter(destinations, (d) => !ids.includes(d.id))
	const unresolved = Arr.filter(ids, (id) => !Arr.some(destinations, (d) => d.id === id))
	const canAdd = available.length > 0 || Policy.can(v.grants, "alerts:manage")
	return Panel(h, { edge: "subtle", divided: true }).children(
		...Arr.map(selected, (destination) => SelectedRow(h, v, tier, destination)),
		...Arr.map(unresolved, (id) => UnresolvedRow(h, tier, id)),
		selected.length === 0 &&
			unresolved.length === 0 &&
			h.p
				.class("px-3 py-2.5 text-sm text-muted-foreground")
				.children(
					canAdd ? emptyText : "No destinations exist yet, and only an org admin can add one.",
				),
		AddMenu(h, v, tier, available),
	)
}
