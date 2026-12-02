// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { GatedSwitch } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import type { V2AlertMaintenanceWindow } from "@maple/domain/http/v2"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import * as Menu from "@maple/views/ui/menu"
import {
	excludesBaselines,
	isEndedOnce,
	occurrenceStateAt,
	occurrenceText,
	scheduleSummary,
	windowSilencesHref,
} from "../../../../page/alerts/shared/maintenance-windows"
import { silenceScopeParts } from "../../../../page/alerts/shared/silences"
import { HubMessage as Message } from "./messages"
import { type Model } from "./model"
import { windowMenuId } from "./update"
import { canManageAlerts } from "../../../../page/kit/session-grants"
import { gatedEntries } from "../../../../page/kit/gated-controls"
import type { Html } from "@effect/ui/html"
import { GatedControl } from "@/native/kit/GatedControl"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon, RowIcon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Maintenance tab: planned, recurring quiet periods, each written ahead as silences.

type H = Html.H<Message>

/** "service checkout · rule Checkout errors"; before rules sync, rules are counted rather than named. */
const scopeText = (model: Model, window: V2AlertMaintenanceWindow): string => {
	const ruleIds = window.matchers.rule_ids ?? []
	const rules = model.rules
	if (rules === null)
		return Arr.join(
			[
				...silenceScopeParts({ ...window.matchers, rule_ids: [] }, () => ""),
				...(ruleIds.length === 0
					? []
					: [ruleIds.length === 1 ? "1 rule" : `${ruleIds.length} rules`]),
			],
			" · ",
		)
	const ruleName = (id: string): string =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(rules, (rule) => rule.id === id),
				(rule) => rule.name,
			),
			() => "deleted rule",
		)
	return Arr.join(silenceScopeParts(window.matchers, ruleName), " · ")
}

const rowMenu = (h: H, model: Model, window: V2AlertMaintenanceWindow) => {
	const menuId = windowMenuId(window.id)
	const entries: ReadonlyArray<MenuEntry> = [
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{
			_tag: "Item",
			value: "delete",
			label: "Delete",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: model.deletingWindowId === window.id,
		},
	]
	return RowActionsMenu(h, {
		slotId: menuId,
		model: model.menus[menuId] ?? Menu.init(menuId),
		entries: gatedEntries(model, "alerts:manage", entries),
		label: `Actions for ${window.name}`,
		toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
	})
	// EUI-TODO: rowActionsMenu is `RowActionsMenu(h, { key, id, entries, onEmit, label, className })` from @maple/views/kit/RowActionsMenu now: it mounts its own `Menu`, no submodel
}

/** One window: name and markers, its schedule, what it covers and when it next runs. */
export const windowRow = (
	h: H,
	model: Model,
	window: V2AlertMaintenanceWindow,
	options: Readonly<{ nowMs: number; timeZone: string }>,
) => {
	const isRunning = window.enabled && occurrenceStateAt(window, options.nowMs)._tag === "Running"
	// A one-off window that has ended cannot run again, so there is nothing to switch on.
	const isEnded = isEndedOnce(window, options.nowMs)
	const scope = scopeText(model, window)
	return h.li
		.class("px-4 py-3")
		.key(window.id)
		.children(
			HStack(h, { gap: "3", align: "start" }).children(
				RowIcon(h, "CalendarIcon"),
				VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
					HStack(h, { gap: "2", wrap: true }).children(
						Typography(h, {
							size: "sm",
							weight: "medium",
							truncate: true,
							as: "p",
							className: "min-w-0",
						}).children(window.name),
						isRunning ? [Badge(h, { variant: "live" }).children("Running")] : [],
						isEnded ? [Badge(h, { variant: "muted" }).children("Ended")] : [],
						excludesBaselines(window)
							? [Badge(h, { variant: "meta" }).children("Excluded from baselines")]
							: [],
					),
					Typography(h, { size: "xs", tone: "muted", as: "p", className: "break-words" }).children(
						scheduleSummary(window.schedule, options.nowMs, options.timeZone),
					),
					Typography(h, { size: "xs", tone: "muted", as: "p", className: "break-words" }).children(
						Arr.join([scope, occurrenceText(window, options.nowMs, options.timeZone)], " · "),
					),
					TextLink(h, {
						href: windowSilencesHref(window.id),
						tone: "muted",
						size: "xs",
						className: "self-start",
					}).children("Occurrences"),
				),
				HStack(h, { gap: "2", className: "shrink-0" }).children(
					GatedSwitch(
						h,
						model,
						"alerts:manage",
						SwitchControl(h, {
							id: `window-switch-${window.id}`,
							inputId: `window-switch-input-${window.id}`,
							isChecked: window.enabled,
							isDisabled:
								isEnded ||
								!canManageAlerts(model) ||
								model.togglingWindowIds.includes(window.id),
							ariaLabel: window.enabled ? `Disable ${window.name}` : `Enable ${window.name}`,
							onToggle: Message.ClickedToggleWindow({ windowId: window.id }),
						}),
					),
					rowMenu(h, model, window),
				),
			),
		)
}

const windowsEmpty = (h: H, model: Model) =>
	ListEmpty(h, {
		icon: "CalendarIcon",
		title: "No maintenance windows yet",
		description: [
			"Plan quiet periods once or every week, like a nightly backup or a weekend migration. Each occurrence silences the rules it covers, so no one is paged.",
			...(canManageAlerts(model) ? [] : [" Ask an org admin to create one."]),
		],
		actions: [
			GatedControl(h, model, "alerts:manage", (isLocked) =>
				Button(h, { size: "sm", isDisabled: isLocked || model.nowMs === null }, [
					Icon(h, "PlusIcon"),
					"Create window",
				]).on("click", Message.ClickedNewWindow()),
			),
		],
	})

const windowsList = (
	h: H,
	model: Model,
	windows: ReadonlyArray<V2AlertMaintenanceWindow>,
	options: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	windows.length === 0
		? windowsEmpty(h, model)
		: BorderedBox(h, { overflow: "hidden" }).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(windows, (window) => windowRow(h, model, window, options)),
				),
			)

export const hasWindows = (model: Model): boolean =>
	Option.exists(AsyncData.getData(model.windows.data), (windows) => windows.length > 0)

/** The Maintenance tab: the windows, or their empty, loading or failed state. */
export const maintenanceTab = (h: H, model: Model, nowMs: number, timeZone: string) => {
	const loading = VStack(h, { gap: "3" }).children(
		Skeleton(h, { className: "h-20 w-full" }),
		Skeleton(h, { className: "h-20 w-full" }),
	)
	const options = { nowMs, timeZone }
	return AsyncData.match(model.windows.data, {
		onIdle: () => loading,
		onLoading: () => loading,
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load maintenance windows",
				onRetry: Message.ClickedRetryWindows(),
				className: "py-12",
			}),
		onRefreshing: (windows) => windowsList(h, model, windows, options),
		onStale: ({ data }) => windowsList(h, model, data, options),
		onSuccess: (windows) => windowsList(h, model, windows, options),
	})
}

/** "Delete {window}?": ends a running occurrence and drops the ones ahead. */
export const deleteWindowDialog = (h: H, model: Model) => {
	const name = Option.getOrElse(
		Option.map(
			Arr.findFirst(
				Option.getOrElse(AsyncData.getData(model.windows.data), () => []),
				(window) => window.id === model.confirmDeleteWindowId,
			),
			(window) => window.name,
		),
		() => "maintenance window",
	)
	return ConfirmDialog(h, {
		slotId: "alerts-delete-window",
		model: model.deleteWindowDialog,
		toParentMessage: (message) => Message.GotDeleteWindowDialogMessage({ message }),
		title: `Delete ${name}?`,
		description:
			"An occurrence in progress ends now and the ones ahead are dropped. Past occurrences stay listed as ended silences.",
		confirmLabel: "Delete window",
		isPending: model.deletingWindowId !== null,
		onConfirm: Message.ClickedConfirmDeleteWindow(),
	})
	// EUI-TODO: confirmDialog is `ConfirmDialog(h, { id, open, onClose, ... })` from @maple/views/kit/ConfirmDialog now: a `Dialog` component the page opens with `open`, not a Dialog submodel
}
