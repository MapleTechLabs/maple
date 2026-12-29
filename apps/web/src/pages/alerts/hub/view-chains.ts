import { RowWarning } from "../../../kit/ChainConnector"
import { GatedLinkButton, GatedMenuEntries } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { AlertDestinationId } from "@maple/domain/http"
import type { V2EscalationChain } from "@maple/domain/http/v2"
import { pluralize } from "@maple/ui/lib/format"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import { Array as Arr, Option } from "effect"
import { chainDeleteConfirm } from "../../../kit/ChainDeleteConfirm"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import {
	cannotRespondCountText,
	chainHref,
	chainSummary,
	newChainHref,
} from "../model/shared/escalation-chains"
import { oncallTabHref } from "../model/shared/oncall-schedules"
import { memberName } from "../model/shared/org-members"
import { HubMessage as Message } from "./messages"
import { type HubState as Model, listOf } from "./state"
import { chainInUseMessage, chainRuleNames } from "./chains"
import { chainMenuId, DELETE_CHAIN_DIALOG_ID } from "./def"
import { canManageOnCall } from "../../../kit/session-grants"
import type { Html } from "effect/ui/html"
import { SectionHeading } from "../../../kit/SectionHeading"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon, RowIcon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const nameOfDestination =
	(rows: ReadonlyArray<AlertDestinationRow>, isLoaded: boolean) =>
	(id: AlertDestinationId): string =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(rows, (row) => row.id === id),
				(row) => row.name,
			),
			() => (isLoaded ? "an unavailable destination" : "a destination"),
		)

/** Name, the steps in one line, and how many rules start it. */
export const chainRow = (
	h: H,
	model: Model,
	chain: V2EscalationChain,
	destinations: ReadonlyArray<AlertDestinationRow>,
) => {
	const summary = chainSummary(chain, nameOfDestination(destinations, model.isDestinationsLoaded), {
		userName: (id) => memberName(model.members, id),
		// Before the schedules load the summary says "the on-call"; once loaded, a missing one is deleted.
		scheduleName: (id) =>
			model.schedules._tag !== "Loaded"
				? undefined
				: Option.getOrElse(
						Option.map(
							Arr.findFirst(model.schedules.value, (schedule) => schedule.id === id),
							(schedule) => schedule.name,
						),
						() => "a deleted schedule",
					),
	})
	const ruleCount = chain.rule_ids.length
	const ruleNames = chainRuleNames(model.rules, chain)
	const menuId = chainMenuId(chain.id)
	const entries: ReadonlyArray<MenuEntry<Message>> = [
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{
			_tag: "Item",
			value: "delete",
			label: "Delete",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: model.model.deletingChainId === chain.id,
		},
	]
	const usage =
		ruleCount === 0 ? "Not used by any rule" : `Used by ${ruleCount} ${pluralize(ruleCount, "rule")}`
	return h.li
		.class("px-4 py-3")
		.key(chain.id)
		.children(
			HStack(h, { gap: "3", align: "start" }).children(
				RowIcon(h, "BellIcon"),
				VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
					Typography(h, { size: "sm", weight: "medium", truncate: true, as: "p" }).children(
						TextLink(h, {
							href: chainHref(chain.id),
							tone: "inherit",
							className: "block truncate",
						}).children(chain.name),
					),
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: "line-clamp-2 break-words",
					})
						.attr("title", summary)
						.children(summary),
					Option.match(cannotRespondCountText(chain, model.members), {
						onNone: () => [],
						onSome: (text) => [RowWarning(h, { icon: "AlertWarningIcon", text })],
					}),
				),
				HStack(h, { gap: "2", className: "shrink-0" }).children(
					Typography(h, {
						size: "xs",
						tone: "muted",
						numeric: true,
						className: "hidden whitespace-nowrap sm:inline",
					})
						.attrs(ruleNames.length === 0 ? {} : tooltipTrigger(Arr.join(ruleNames, ", ")))
						.children(usage),
					RowActionsMenu(h, {
						key: menuId,
						id: menuId,
						entries: GatedMenuEntries(model, "oncall:manage", entries),
						label: `Actions for ${chain.name}`,
						onEmit: (event) =>
							event._tag === "SelectedItem"
								? Message.PickedRowAction({ menuId, value: event.value })
								: undefined,
					}),
				),
			),
		)
}

const chainsEmpty = (h: H, model: Model) =>
	ListEmpty(h, {
		icon: "BellIcon",
		title: "No escalation chains yet",
		description: [
			"A chain pages one set of destinations, waits for someone to acknowledge, then pages the next. A rule's severity tier can start one on top of its own destinations.",
			...(canManageOnCall(model) ? [] : [" Ask an admin or engineer to create one."]),
		],
		actions: [
			GatedLinkButton(h, model, "oncall:manage", { size: "sm", href: newChainHref() }, [
				Icon(h, "PlusIcon"),
				"Create chain",
			]),
		],
		docs: "escalationChains",
	})

/** The chains list, or its empty, loading or failed state. */
export const chainsList = (
	h: H,
	model: Model,
	chains: ReadonlyArray<V2EscalationChain>,
	destinations: ReadonlyArray<AlertDestinationRow>,
) =>
	chains.length === 0
		? chainsEmpty(h, model)
		: BorderedBox(h, { overflow: "hidden" }).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(chains, (chain) => chainRow(h, model, chain, destinations)),
				),
			)

const chainsBody = (h: H, model: Model) => {
	const destinations = model.destinationRows
	return model.chains._tag === "Loading"
		? h.div
				.class("space-y-3")
				.children(
					Skeleton(h, { className: "h-16 w-full" }),
					Skeleton(h, { className: "h-16 w-full" }),
				)
		: model.chains._tag === "Failed"
			? ErrorState(h, {
					failure: model.chains.failure,
					title: "Couldn't load escalation chains",
					onRetry: Message.ClickedRetryChains(),
				})
			: chainsList(h, model, model.chains.value, destinations)
}

/** The way to On-call whatever the sidebar lists: its own read can be minutes behind a first schedule. */
const onCallLink = (h: H, model: Model) => {
	if (model.schedules._tag === "Loading") return []
	const isEmpty = model.schedules._tag === "Loaded" && model.schedules.value.length === 0
	return isEmpty && !canManageOnCall(model)
		? []
		: [
				" ",
				TextLink(h, { href: oncallTabHref() }).children(
					isEmpty ? "Set up on-call" : "View on-call schedules",
				),
			]
}

const hasChains = (model: Model): boolean => listOf(model.chains).length > 0

/** "Escalation chains": the heading, its New chain button once one exists, and the list. */
export const chainsSection = (h: H, model: Model) =>
	h.section.class("space-y-4").children(
		h.div(
			SectionHeading(h, {
				title: "Escalation chains",
				actions: hasChains(model)
					? GatedLinkButton(
							h,
							model,
							"oncall:manage",
							{ size: "sm", variant: "outline", href: newChainHref() },
							[Icon(h, "PlusIcon"), "New chain"],
						)
					: undefined,
			}),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Page step by step until someone acknowledges. Acknowledging pauses a chain and resolving ends it.",
				...onCallLink(h, model),
			),
		),
		chainsBody(h, model),
	)

/**
 * "Delete {chain}?": as on the chain's page, the rules that start it are listed and hold the
 * delete. A 409 from a rule attached since the list was read stays in the dialog.
 */
export const deleteChainDialog = (h: H, model: Model) => {
	const chain = Arr.findFirst(
		listOf(model.chains),
		(candidate) => candidate.id === model.model.confirmDeleteChainId,
	)
	const name = Option.getOrElse(
		Option.map(chain, (found) => found.name),
		() => "escalation chain",
	)
	const confirm = chainDeleteConfirm(h, chain, model.rules)
	const error =
		model.model.isDeleteChainInUse && model.model.confirmDeleteChainId !== null
			? chainInUseMessage(model.rules, listOf(model.chains), model.model.confirmDeleteChainId)
			: model.model.deleteChainError
	const children = [
		...(confirm.ruleList === null ? [] : [confirm.ruleList]),
		...(error === null
			? []
			: [
					Alert(h, { variant: "crit", size: "sm" }).children(
						Icon(h, "CircleXmarkIcon"),
						AlertTitle(h).children("Couldn't delete chain"),
						AlertDescription(h).children(error),
					),
				]),
	]
	return ConfirmDialog(h, {
		id: DELETE_CHAIN_DIALOG_ID,
		open: model.model.confirmDeleteChainId !== null,
		onClose: Message.ClosedDeleteDialog(),
		title: `Delete ${name}?`,
		description: confirm.description,
		...(children.length > 0 && { children }),
		confirmLabel: "Delete chain",
		isPending: model.model.deletingChainId !== null,
		isConfirmDisabled: confirm.isInUse,
		onConfirm: Message.ClickedConfirmDeleteChain(),
	})
}
