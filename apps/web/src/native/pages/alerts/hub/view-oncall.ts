// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { RowWarning } from "../../../kit/ChainConnector"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import { pluralize } from "@maple/ui/lib/format"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import * as Menu from "@maple/views/ui/menu"
import {
	formatShiftEdge,
	formatUntil,
	newScheduleHref,
	scheduleHref,
} from "../../../../page/alerts/shared/oncall-schedules"
import { memberImageOf, memberName } from "../../../../page/alerts/shared/org-members"
import { coverageGapsText, departedText } from "../../../../page/alerts/shared/schedule-health"
import { rowWarnings } from "../../../../page/kit/row-warning"
import { HubMessage as Message } from "./messages"
import { type Model } from "./model"
import { DELETE_SCHEDULE_DIALOG_ID, scheduleMenuId } from "./update"
import { canManageOnCall } from "../../../../page/kit/session-grants"
import { gatedEntries } from "../../../../page/kit/gated-controls"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { SectionHeading } from "@/native/kit/SectionHeading"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon, RowIcon } from "@maple/views/kit/Icon"
import { PersonLabel } from "@maple/views/kit/PersonAvatar"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

/**
 * Who holds the schedule now, with when they hand off; "Nobody on call" in a gap. The handoff
 * reads on the schedule's clock, so `withZone` names it where the zone is not shown beside it.
 */
const onCallPerson = (h: H, model: Model, schedule: V2OnCallSchedule, withZone: boolean) =>
	Option.match(Option.fromNullishOr(schedule.on_call_now), {
		onNone: () =>
			HStack(h, { gap: "2" }).children(
				Icon(h, "UserIcon", { size: 14, className: "shrink-0 text-foreground-subtle" }),
				Typography(h, { size: "sm", tone: "muted", className: "whitespace-nowrap" }).children(
					"Nobody on call",
				),
			),
		onSome: (now) =>
			PersonLabel(h, {
				name: memberName(model.members, now.user_id),
				...memberImageOf(model.members, now.user_id),
				detail: `until ${formatShiftEdge(toEpochMs(now.ends_at), schedule.time_zone)}${withZone ? ` ${schedule.time_zone}` : ""}`,
			}),
	})

const layerCount = (schedule: V2OnCallSchedule) =>
	`${schedule.layers.length} ${pluralize(schedule.layers.length, "layer")}`

/** Under the row's name: the gaps ahead and the participants who left; nothing for a healthy schedule. */
const scheduleWarnings = (
	h: H,
	model: Model,
	schedule: V2OnCallSchedule,
): ReadonlyArray<View.Content<Message>> => {
	const warnings = [
		...Option.match(coverageGapsText(schedule), {
			onNone: () => [],
			onSome: (text) => [RowWarning(h, { icon: "AlertWarningIcon", text })],
		}),
		...Option.match(departedText(model.members, schedule), {
			onNone: () => [],
			onSome: (text) => [RowWarning(h, { icon: "UserIcon", text })],
		}),
	]
	return warnings.length === 0 ? [] : [rowWarnings(h, warnings)]
}

const scheduleRow = (h: H, model: Model, schedule: V2OnCallSchedule, nowMs: number) => {
	const menuId = scheduleMenuId(schedule.id)
	const entries: ReadonlyArray<MenuEntry> = [
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{
			_tag: "Item",
			value: "delete",
			label: "Delete",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: model.deletingScheduleId === schedule.id,
		},
	]
	const handoff = Option.match(Option.fromNullishOr(schedule.on_call_now), {
		onNone: () => "No one scheduled",
		onSome: (now) => `Hands off ${formatUntil(nowMs, toEpochMs(now.ends_at))}`,
	})
	return h.li
		.class("px-4 py-3")
		.key(schedule.id)
		.children(
			HStack(h, { gap: "3", wrap: true }).children(
				HStack(h, {
					gap: "3",
					align: "start",
					grow: true,
					shrink: true,
					className: "basis-60",
				}).children(
					RowIcon(h, "CalendarIcon"),
					VStack(h, { gap: "0.5", shrink: true }).children(
						TextLink(h, {
							href: scheduleHref(schedule.id),
							tone: "foreground",
							className: "min-w-0",
						}).children(
							Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
								schedule.name,
							),
						),
						Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
							`${schedule.time_zone} · ${layerCount(schedule)}`,
						),
						scheduleWarnings(h, model, schedule),
					),
				),
				HStack(h, { gap: "4", className: "w-full pl-7 sm:w-auto sm:pl-0" }).children(
					h.div
						.class("min-w-0 flex-1 sm:w-56 sm:flex-none")
						.children(onCallPerson(h, model, schedule, false)),
					Typography(h, {
						size: "xs",
						tone: "muted",
						numeric: true,
						className: "hidden shrink-0 whitespace-nowrap sm:inline sm:w-36",
					}).children(handoff),
					RowActionsMenu(h, {
						slotId: menuId,
						model: model.menus[menuId] ?? Menu.init(menuId),
						entries: gatedEntries(model, "oncall:manage", entries),
						label: `Actions for ${schedule.name}`,
						toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
					}),
					// EUI-TODO: rowActionsMenu is `RowActionsMenu(h, { key, id, entries, onEmit, label, className })` from @maple/views/kit/RowActionsMenu now: it mounts its own `Menu`, no submodel
				),
			),
		)
}

const schedulesEmpty = (h: H, model: Model) =>
	ListEmpty(h, {
		icon: "CalendarIcon",
		title: "No on-call schedules yet",
		description: [
			"A schedule says who is on call when: people take turns in layers that hand off daily, weekly or every few hours, and overrides cover swaps. Escalation chains page whoever is on call.",
			...(canManageOnCall(model) ? [] : [" Ask an org admin to create one."]),
		],
		actions: [
			GatedLinkButton(h, model, "oncall:manage", { size: "sm", href: newScheduleHref() }, [
				Icon(h, "PlusIcon"),
				"Create schedule",
			]),
		],
		docs: "onCallSchedules",
	})

const schedulesList = (h: H, model: Model, schedules: ReadonlyArray<V2OnCallSchedule>, nowMs: number) =>
	schedules.length === 0
		? schedulesEmpty(h, model)
		: BorderedBox(h, { overflow: "hidden" }).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(schedules, (schedule) => scheduleRow(h, model, schedule, nowMs)),
				),
			)

const LOADING_ROWS = ["h-16 w-full", "h-16 w-full"]

/** The On-call tab: what schedules are, then the list, or its empty, loading or failed state. */
export const oncallTab = (h: H, model: Model, nowMs: number) => {
	const loading = VStack(h, { gap: "3" }).children(
		Arr.map(LOADING_ROWS, (row) => Skeleton(h, { className: row })),
	)
	return h.section.class("space-y-4").children(
		h.div(
			SectionHeading(h, { title: "On-call schedules" }),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Who is on call when. Later layers sit on top of earlier ones, and an override beats every layer.",
			),
		),
		AsyncData.match(model.schedules.data, {
			onIdle: () => loading,
			onLoading: () => loading,
			onFailure: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load on-call schedules",
					onRetry: Message.ClickedRetrySchedules(),
				}),
			onRefreshing: (schedules) => schedulesList(h, model, schedules, nowMs),
			onStale: ({ data }) => schedulesList(h, model, data, nowMs),
			onSuccess: (schedules) => schedulesList(h, model, schedules, nowMs),
		}),
	)
}

/** The org has a schedule: the header offers another. */
export const hasSchedules = (model: Model): boolean =>
	Option.exists(AsyncData.getData(model.schedules.data), (schedules) => schedules.length > 0)

const stripItem = (h: H, model: Model, schedule: V2OnCallSchedule) =>
	VStack(h, { gap: "1", shrink: true, className: "min-w-44 flex-1 basis-56" })
		.key(schedule.id)
		.children(
			TextLink(h, { href: scheduleHref(schedule.id), tone: "muted", className: "min-w-0" }).children(
				Typography(h, { size: "xs", truncate: true }).children(schedule.name),
			),
			onCallPerson(h, model, schedule, true),
		)

/** "On call now": each schedule's current person, atop the inbox; nothing without schedules. */
export const whoIsOnCallStrip = (h: H, model: Model): ReadonlyArray<View.Content<Message>> => {
	const schedules = Option.getOrElse(AsyncData.getData(model.schedules.data), () => [])
	return schedules.length === 0
		? []
		: [
				BorderedBox(h, { overflow: "hidden", as: "section" })
					.attr("aria-label", "On call now")
					.children(
						VStack(h, { gap: "3", className: "p-4" }).children(
							Eyebrow(h, { as: "h2" }, ["On call now"]),
							HStack(h, {
								gap: "6",
								wrap: true,
								align: "start",
								className: "gap-y-3",
							}).children(Arr.map(schedules, (schedule) => stripItem(h, model, schedule))),
						),
					),
			]
}

/** "Delete {schedule}?": the 409 that names the chains paging it stays in the dialog. */
export const deleteScheduleDialog = (h: H, model: Model) => {
	const name = Option.getOrElse(
		Option.map(
			Arr.findFirst(
				Option.getOrElse(AsyncData.getData(model.schedules.data), () => []),
				(schedule) => schedule.id === model.confirmDeleteScheduleId,
			),
			(schedule) => schedule.name,
		),
		() => "schedule",
	)
	return ConfirmDialog(h, {
		slotId: DELETE_SCHEDULE_DIALOG_ID,
		model: model.deleteScheduleDialog,
		toParentMessage: (message) => Message.GotDeleteScheduleDialogMessage({ message }),
		// A long unbroken name wraps inside the dialog instead of running out of it.
		title: [Typography(h, { className: "wrap-anywhere" }).children(`Delete ${name}?`)],
		description: "Its overrides go with it. This cannot be undone.",
		...(model.deleteScheduleError !== null && {
			children: [
				Alert(h, { variant: "crit", size: "sm" }).children(
					Icon(h, "CircleXmarkIcon"),
					AlertTitle(h).children("Couldn't delete schedule"),
					AlertDescription(h).children(model.deleteScheduleError),
				),
			],
		}),
		confirmLabel: "Delete schedule",
		isPending: model.deletingScheduleId !== null,
		onConfirm: Message.ClickedConfirmDeleteSchedule(),
	})
	// EUI-TODO: confirmDialog is `ConfirmDialog(h, { id, open, onClose, ... })` from @maple/views/kit/ConfirmDialog now: a `Dialog` component the page opens with `open`, not a Dialog submodel
}
