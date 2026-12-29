/** The hub's update helpers: navigation, toasts, the list keys and the row menus' picks. */
import { Command, Component } from "effect/ui"
import { buildDestinationUpdateParamsV2, destinationToFormState } from "@maple/web-data/alerts/form-utils"
import { rowToAlertDestinationDocument, rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Number as Num, Array as Arr, Effect, Option, String as Str } from "effect"
import { chainHref } from "../model/shared/escalation-chains"
import { editScheduleHref } from "../model/shared/oncall-schedules"
import { alertsHref, ruleHref } from "../../../kit/alert-links"
import { editMonitorHref } from "../../../kit/uptime/commands"
import type { AlertsHubSearch, AlertsTab } from "../../../route/search"
import { Navigate, toast } from "../../../app-requests"
import type { HubModel } from "./def"
import { type HubState, listOf } from "./state"
import { ToggleMonitor, ToggleRule, UpdateDestination } from "./writes"

export { toast }

export const navigate = (search: typeof AlertsHubSearch.Type, tab: AlertsTab) =>
	Navigate.make({ url: alertsHref(search, tab), isReplace: false })

/** A search box's text as it is typed: one history entry however many keys. */
export const searchFor = (search: typeof AlertsHubSearch.Type, value: string, tab: AlertsTab) =>
	Navigate.make({
		url: alertsHref({ ...search, q: value === "" ? undefined : value }, tab),
		isReplace: true,
	})

/** The hub without its `?sheet=`, in the entry that held it: a closed panel never comes back on Back. */
export const dropSheet = (search: typeof AlertsHubSearch.Type, tab: AlertsTab) =>
	Navigate.make({ url: alertsHref({ ...search, sheet: undefined }, tab), isReplace: true })

export const navigateTo = (url: string) => Navigate.make({ url, isReplace: false })

export const withoutId = <A extends string>(ids: ReadonlyArray<A>, id: A): ReadonlyArray<A> =>
	Arr.filter(ids, (existing) => existing !== id)

/** Keeps the keyboard-focused Inbox row in view, after the render that marks it. */
export const ScrollFocusedIncident = Command.make("alertsHub/ScrollFocusedRow", {}, () =>
	Effect.callback<typeof Component.noop>((resume) => {
		const handle = requestAnimationFrame(() => {
			const visible = Arr.findFirst(
				[...document.querySelectorAll<HTMLElement>("[data-focused]")],
				(row) => row.getClientRects().length > 0,
			)
			if (Option.isSome(visible)) visible.value.scrollIntoView({ block: "nearest" })
			resume(Effect.succeed(Component.noop))
		})
		return Effect.sync(() => cancelAnimationFrame(handle))
	}),
)

/** A row menu's pick: what it acts on is in its id (`kind:<id>`, a rule's `rule:<id>@<group>`). */
export type RowPick =
	| Readonly<{ _tag: "None" }>
	| Readonly<{ _tag: "Model"; model: HubModel }>
	| Readonly<{ _tag: "Run"; model: HubModel; command: PickCommand }>

type PickCommand =
	| ReturnType<typeof navigateTo>
	| ReturnType<typeof ToggleRule.make>
	| ReturnType<typeof ToggleMonitor.make>
	| ReturnType<typeof UpdateDestination.make>

const none: RowPick = { _tag: "None" }
const withModel = (model: HubModel): RowPick => ({ _tag: "Model", model })
const run = (model: HubModel, command: PickCommand): RowPick => ({ _tag: "Run", model, command })

const monitorPick = (s: HubState, id: string, value: string): RowPick =>
	Option.match(
		Arr.findFirst(listOf(s.monitors), (monitor) => monitor.id === id),
		{
			onNone: () => none,
			onSome: (monitor) =>
				value === "toggle"
					? s.model.togglingMonitorIds.includes(monitor.id)
						? none
						: run(
								{
									...s.model,
									togglingMonitorIds: [...s.model.togglingMonitorIds, monitor.id],
								},
								ToggleMonitor.make({ monitorId: monitor.id, enabled: !monitor.enabled }),
							)
					: value === "edit"
						? run(s.model, navigateTo(editMonitorHref(monitor.id)))
						: withModel({ ...s.model, confirmDeleteMonitorId: monitor.id }),
		},
	)

const chainPick = (s: HubState, id: string, value: string): RowPick =>
	Option.match(
		Arr.findFirst(listOf(s.chains), (chain) => chain.id === id),
		{
			onNone: () => none,
			onSome: (chain) =>
				value === "delete"
					? withModel({
							...s.model,
							confirmDeleteChainId: chain.id,
							deleteChainError: null,
							isDeleteChainInUse: false,
						})
					: run(s.model, navigateTo(chainHref(chain.id))),
		},
	)

const schedulePick = (s: HubState, id: string, value: string): RowPick =>
	Option.match(
		Arr.findFirst(listOf(s.schedules), (schedule) => schedule.id === id),
		{
			onNone: () => none,
			onSome: (schedule) =>
				value === "delete"
					? withModel({
							...s.model,
							confirmDeleteScheduleId: schedule.id,
							deleteScheduleError: null,
						})
					: run(s.model, navigateTo(editScheduleHref(schedule.id))),
		},
	)

const windowPick = (s: HubState, id: string, value: string): RowPick =>
	Option.match(
		Arr.findFirst(listOf(s.windows), (window) => window.id === id),
		{
			onNone: () => none,
			onSome: (window) =>
				value === "delete"
					? withModel({ ...s.model, confirmDeleteWindowId: window.id })
					: withModel({
							...s.model,
							windowDialog: { window },
							openings: Num.increment(s.model.openings),
						}),
		},
	)

const rulePick = (s: HubState, target: string, value: string): RowPick => {
	const id = Str.split("@")(target)[0]
	const rule = Option.flatMap(
		Arr.findFirst(s.rules ?? [], (row) => row.id === id),
		(row) => rowToAlertRuleDocument(row, new Map()),
	)
	return Option.match(rule, {
		onNone: () => none,
		onSome: (row) =>
			value === "open"
				? run(s.model, navigateTo(ruleHref(row.id)))
				: s.model.togglingRuleId !== null
					? none
					: run(
							{ ...s.model, togglingRuleId: row.id },
							ToggleRule.make({ ruleId: row.id, isEnabled: !row.enabled }),
						),
	})
}

const destinationPick = (s: HubState, id: string, value: string): RowPick =>
	Option.match(
		Option.flatMap(
			Arr.findFirst(s.destinationRows, (row) => row.id === id),
			rowToAlertDestinationDocument,
		),
		{
			onNone: () => none,
			onSome: (destination) =>
				value === "delete"
					? withModel({ ...s.model, confirmDeleteId: destination.id })
					: withModel({
							...s.model,
							destinationDialog: {
								form: destinationToFormState(destination),
								editingId: destination.id,
							},
							openings: Num.increment(s.model.openings),
						}),
		},
	)

export const rowPick = (s: HubState, menuId: string, value: string): RowPick => {
	const [kind, ...rest] = Str.split(":")(menuId)
	const target = Arr.join(rest, ":")
	switch (kind) {
		case "monitor":
			return monitorPick(s, target, value)
		case "chain":
			return chainPick(s, target, value)
		case "schedule":
			return schedulePick(s, target, value)
		case "window":
			return windowPick(s, target, value)
		case "rule":
			return rulePick(s, target, value)
		case "destination":
			return destinationPick(s, target, value)
		default:
			return none
	}
}

/** The row's switch: the destination with `enabled` flipped. */
export const toggleDestination = (s: HubState, id: string) =>
	Option.map(
		Option.flatMap(
			Arr.findFirst(s.destinationRows, (row) => row.id === id),
			rowToAlertDestinationDocument,
		),
		(destination) =>
			UpdateDestination.make({
				destinationId: destination.id,
				payload: buildDestinationUpdateParamsV2({
					...destinationToFormState(destination),
					enabled: !destination.enabled,
				}),
			}),
	)
