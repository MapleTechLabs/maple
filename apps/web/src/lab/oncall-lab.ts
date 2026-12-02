import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { OnCallOverrideId } from "@maple/domain/http"
import { zonedDayStart } from "@maple/views/ui/shift-timeline"
import { Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as Menu from "@maple/views/ui/menu"
import { keepLocal } from "./local-commands"
import * as HubMessage from "../page/alerts/hub/message"
import * as HubModel from "../page/alerts/hub/model"
import * as HubUpdate from "../page/alerts/hub/update"
import { breadcrumbs as hubBreadcrumbs, view as hubView } from "../page/alerts/hub/view"
import * as IncidentMessage from "../page/alerts/incident/message"
import * as IncidentModel from "../page/alerts/incident/model"
import * as IncidentUpdate from "../page/alerts/incident/update"
import { breadcrumbsOf as incidentBreadcrumbs, view as incidentView } from "../page/alerts/incident/view"
import * as ScheduleMessage from "../page/alerts/schedule/message"
import * as ScheduleModel from "../page/alerts/schedule/model"
import * as ScheduleUpdate from "../page/alerts/schedule/update"
import { breadcrumbsOf as scheduleBreadcrumbs, view as scheduleView } from "../page/alerts/schedule/view"
import { chainDestinations, chainUuid } from "../page/alerts/shared/escalation-test-fixtures"
import {
	checkoutCalendarFeed,
	checkoutOverrides,
	checkoutSchedule,
	checkoutShifts,
	DST_NOW,
	formerMemberId,
	memberId,
	mixedTargetChain,
	overrideUuid,
	ONCALL_NOW,
	onCallGapEvent,
	oncallMembers,
	pagedEvents,
	populatedSchedules,
	schedulePublicId,
} from "../page/alerts/shared/oncall-test-fixtures"
import { hubAt, incidentRow, INCIDENT_ID, ORG, ruleRow } from "../page/kit/alert-test-rows"
import type { PageContext } from "../page/contract"
import type { Resources } from "../platform/resources"
import { toEpochMs } from "@maple/ui/lib/time-format"

// `/lab/oncall`: on-call schedules in the hub (the On-call tab and the inbox's "On call now"
// strip), the calendar with overrides, a DST week and a participant who left
// the org, the chain dialog with people and schedules, and an incident timeline with pages and a
// step that found nobody on call. `?state=` picks one.

export const LabState = Schema.Literals([
	"schedules-empty",
	"schedules",
	"strip",
	"calendar",
	"calendar-dst",
	"calendar-departed",
	"calendar-feed-on",
	"calendar-feed-new",
	"calendar-feed-replace",
	"override-dialog",
	"override-delete",
	"chain-dialog",
	"incident-paged",
])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "schedules",
	),
}))

export const Model = Schema.Struct({
	state: LabState,
	hub: HubModel.Model,
	schedule: ScheduleModel.Model,
	incident: IncidentModel.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotHubMessage: { message: HubMessage.Message },
	GotScheduleMessage: { message: ScheduleMessage.Message },
	GotIncidentMessage: { message: IncidentMessage.Message },
})
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>
type Step<PM, PS> = Readonly<{ model: PM; commands?: ReadonlyArray<Command.Command<PS, never, Resources>> }>

/** The schedule is shown in Berlin; the viewer reads UTC, so the calendar notes both. */
const CONTEXT: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const GRANTS = Policy.grantsOf(["org:engineer"])

/** Reads and writes are dropped: the fixture is all the data there is. */

const fold = <PM, PS>(
	start: Step<PM, PS>,
	messages: ReadonlyArray<PS>,
	step: (model: PM, message: PS) => Step<PM, PS>,
): Step<PM, PS> =>
	Arr.reduce(messages, { model: start.model, commands: keepLocal(start.commands) }, (current, message) => {
		const next = step(current.model, message)
		return { model: next.model, commands: [...(current.commands ?? []), ...keepLocal(next.commands)] }
	})

const hubStep = (model: HubModel.Model, message: HubMessage.Message) =>
	HubUpdate.update(model, message, CONTEXT)

const hubFor = (state: LabState): Step<HubModel.Model, HubMessage.Message> => {
	const tab = state === "strip" ? "inbox" : state === "chain-dialog" ? "routing" : "on-call"
	const entered = HubUpdate.init(hubAt({ tab }), CONTEXT).model
	const schedules = state === "schedules-empty" ? [] : populatedSchedules(ONCALL_NOW)
	const chains = [mixedTargetChain(chainDestinations[0]?.id ?? "")]
	return fold(
		{ model: entered },
		[
			HubMessage.Message.ReadClock({ nowMs: ONCALL_NOW }),
			HubMessage.Message.CompletedFetchSession({ orgId: ORG, grants: GRANTS }),
			HubMessage.Message.CompletedFetchMembers({ result: Result.succeed(oncallMembers) }),
			HubMessage.Message.UpdatedDestinations({ orgId: ORG, rows: chainDestinations }),
			HubMessage.Message.UpdatedRules({
				orgId: ORG,
				rows: [ruleRow(1, { name: "Checkout error rate" }), ruleRow(2)],
			}),
			HubMessage.Message.UpdatedRuleStates({ orgId: ORG, rows: [] }),
			HubMessage.Message.UpdatedIncidents({
				orgId: ORG,
				rows: [incidentRow({ rule_name: "Checkout p95 latency" })],
			}),
			HubMessage.Message.CompletedFetchSchedules({
				key: entered.schedules.key ?? "",
				readAtMs: ONCALL_NOW,
				result: Result.succeed(schedules),
			}),
			HubMessage.Message.CompletedFetchRoutingDeliveries({
				key: entered.routingDeliveries.key ?? "",
				result: Result.succeed([]),
			}),
			HubMessage.Message.CompletedFetchDeliveries({
				key: entered.deliveries.key ?? "",
				result: Result.succeed([]),
			}),
			HubMessage.Message.CompletedFetchChains({
				key: entered.chains.key ?? "",
				result: Result.succeed(chains),
			}),
			...(state === "chain-dialog"
				? [
						HubMessage.Message.GotRowMenuMessage({
							menuId: `chain:${chainUuid(1)}`,
							message: Menu.Message.ClickedItem({
								index: 0,
								item: { kind: "Item", value: "edit" },
							}),
						}),
					]
				: []),
		],
		hubStep,
	)
}

const scheduleStep = (model: ScheduleModel.Model, message: ScheduleMessage.Message) =>
	ScheduleUpdate.update(model, message, CONTEXT)

const scheduleFor = (state: LabState): Step<ScheduleModel.Model, ScheduleMessage.Message> => {
	const nowMs = state === "calendar-dst" ? DST_NOW : ONCALL_NOW
	const start = ScheduleUpdate.init(
		{ _tag: "AlertsSchedule", scheduleId: schedulePublicId(1), search: {} },
		CONTEXT,
	)
	const isFeedOn = state === "calendar-feed-on" || state === "calendar-feed-replace"
	const schedule = checkoutSchedule(
		nowMs,
		state === "calendar-departed" ? [formerMemberId] : [],
		isFeedOn ? new Date(nowMs - 12 * 86_400_000).toISOString() : undefined,
	)
	const loaded = fold(
		start,
		[
			ScheduleMessage.Message.CompletedFetchMembers({ result: Result.succeed(oncallMembers) }),
			ScheduleMessage.Message.CompletedFetchSession({ orgId: ORG, grants: GRANTS }),
			ScheduleMessage.Message.ReadClock({ nowMs }),
			ScheduleMessage.Message.CompletedFetchSchedule({
				key: start.model.schedule.key ?? "",
				readAtMs: nowMs,
				result: Result.succeed(schedule),
			}),
			ScheduleMessage.Message.CompletedFetchOverrides({
				key: start.model.overrides.key ?? "",
				result: Result.succeed(checkoutOverrides(nowMs)),
			}),
		],
		scheduleStep,
	)
	const fromMs = zonedDayStart(nowMs, schedule.time_zone)
	const read = Option.getOrElse(ScheduleUpdate.readRangeOf(loaded.model), () => ({ fromMs, toMs: fromMs }))
	const withShifts = fold(
		loaded,
		[
			ScheduleMessage.Message.CompletedFetchShifts({
				key: loaded.model.shifts.key ?? "",
				result: Result.succeed(checkoutShifts(nowMs, read.fromMs, read.toMs)),
			}),
		],
		scheduleStep,
	)
	return state === "override-dialog"
		? fold(
				withShifts,
				[
					ScheduleMessage.Message.ClickedShift({
						startMs: fromMs + 33 * 3_600_000,
						endMs: fromMs + 41 * 3_600_000,
					}),
					ScheduleMessage.Message.ChangedOverrideUser({ value: memberId(7) }),
				],
				scheduleStep,
			)
		: state === "override-delete"
			? fold(
					withShifts,
					[
						ScheduleMessage.Message.ClickedDeleteOverride({
							overrideId: Schema.decodeSync(OnCallOverrideId)(overrideUuid(2)),
						}),
					],
					scheduleStep,
				)
			: state === "calendar-feed-new"
				? fold(
						withShifts,
						[
							ScheduleMessage.Message.CompletedCreateCalendarFeed({
								result: Result.succeed(checkoutCalendarFeed(nowMs)),
							}),
						],
						scheduleStep,
					)
				: state === "calendar-feed-replace"
					? fold(withShifts, [ScheduleMessage.Message.ClickedReplaceCalendarFeed()], scheduleStep)
					: withShifts
}

const incidentStep = (model: IncidentModel.Model, message: IncidentMessage.Message) =>
	IncidentUpdate.update(model, message, CONTEXT)

const incidentFor = (): Step<IncidentModel.Model, IncidentMessage.Message> => {
	const start = IncidentUpdate.init({ _tag: "AlertIncident", incidentId: INCIDENT_ID, search: {} }, CONTEXT)
	const row = incidentRow({ rule_name: "Checkout p95 latency" })
	const synced = fold(
		start,
		[
			IncidentMessage.Message.ReadClock({ nowMs: toEpochMs(row.first_triggered_at) + 20 * 60_000 }),
			IncidentMessage.Message.UpdatedIncidents({ orgId: ORG, rows: [row] }),
			IncidentMessage.Message.UpdatedRules({
				orgId: ORG,
				rows: [ruleRow(2, { name: "Checkout p95 latency" })],
			}),
			IncidentMessage.Message.UpdatedRuleStates({ orgId: ORG, rows: [] }),
		],
		incidentStep,
	)
	return fold(
		synced,
		[
			IncidentMessage.Message.CompletedFetchActivity({
				key: synced.model.activity.key ?? "",
				result: Result.succeed([
					...pagedEvents(INCIDENT_ID, toEpochMs(row.first_triggered_at)),
					onCallGapEvent(INCIDENT_ID, toEpochMs(row.first_triggered_at), "Weekend coverage"),
				]),
			}),
			IncidentMessage.Message.CompletedFetchEscalation({
				key: synced.model.escalation.key ?? "",
				result: Result.succeed(null),
			}),
			IncidentMessage.Message.CompletedFetchDeliveries({
				key: synced.model.deliveries.key ?? "",
				result: Result.succeed([]),
			}),
			IncidentMessage.Message.CompletedFetchInvestigation({
				key: synced.model.investigation.key ?? "",
				result: Result.succeed(null),
			}),
		],
		incidentStep,
	)
}

const isHub = (state: LabState) =>
	state === "schedules" || state === "schedules-empty" || state === "strip" || state === "chain-dialog"
const isSchedule = (state: LabState) =>
	Str.startsWith("calendar")(state) || Str.startsWith("override-")(state)

export const init = (flags: Flags): Return => {
	const hub = hubFor(flags.state)
	const schedule = scheduleFor(flags.state)
	const incident = incidentFor()
	return {
		model: {
			state: flags.state,
			hub: hub.model,
			schedule: schedule.model,
			incident: incident.model,
		},
		commands: [
			...(isHub(flags.state)
				? Command.mapMessages(hub.commands ?? [], (message) => Message.GotHubMessage({ message }))
				: []),
			...(isSchedule(flags.state)
				? Command.mapMessages(schedule.commands ?? [], (message) =>
						Message.GotScheduleMessage({ message }),
					)
				: []),
			...(flags.state === "incident-paged"
				? Command.mapMessages(incident.commands ?? [], (message) =>
						Message.GotIncidentMessage({ message }),
					)
				: []),
		],
	}
}

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotHubMessage: ({ message: child }) => {
			const next = HubUpdate.update(model.hub, child, CONTEXT)
			return {
				model: { ...model, hub: next.model },
				commands: Command.mapMessages(keepLocal(next.commands), (inner) =>
					Message.GotHubMessage({ message: inner }),
				),
			}
		},
		GotScheduleMessage: ({ message: child }) => {
			const next = ScheduleUpdate.update(model.schedule, child, CONTEXT)
			return {
				model: { ...model, schedule: next.model },
				commands: Command.mapMessages(keepLocal(next.commands), (inner) =>
					Message.GotScheduleMessage({ message: inner }),
				),
			}
		},
		GotIncidentMessage: ({ message: child }) => {
			const next = IncidentUpdate.update(model.incident, child, CONTEXT)
			return {
				model: { ...model, incident: next.model },
				commands: Command.mapMessages(keepLocal(next.commands), (inner) =>
					Message.GotIncidentMessage({ message: inner }),
				),
			}
		},
	})

export const breadcrumbs = (model: Model) =>
	isHub(model.state)
		? hubBreadcrumbs(model.hub)
		: isSchedule(model.state)
			? scheduleBreadcrumbs()
			: incidentBreadcrumbs(model.incident)

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	isHub(model.state)
		? h.submodel({
				slotId: "lab-oncall-hub",
				model: model.hub,
				view: hubView,
				viewInputs: { context: CONTEXT },
				toParentMessage: (message: HubMessage.Message) => Message.GotHubMessage({ message }),
			})
		: isSchedule(model.state)
			? h.submodel({
					slotId: "lab-oncall-schedule",
					model: model.schedule,
					view: scheduleView,
					viewInputs: { context: CONTEXT },
					toParentMessage: (message: ScheduleMessage.Message) =>
						Message.GotScheduleMessage({ message }),
				})
			: h.submodel({
					slotId: "lab-oncall-incident",
					model: model.incident,
					view: incidentView,
					viewInputs: { context: CONTEXT },
					toParentMessage: (message: IncidentMessage.Message) =>
						Message.GotIncidentMessage({ message }),
				})
