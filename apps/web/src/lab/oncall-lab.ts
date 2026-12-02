import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { Effect, Option, Result, Schema, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as Menu from "@maple/views/ui/menu"
import { keepLocal } from "./local-commands"
import * as HubMessage from "../page/alerts/hub/message"
import * as HubModel from "../page/alerts/hub/model"
import * as HubUpdate from "../page/alerts/hub/update"
import { breadcrumbs as hubBreadcrumbs, view as hubView } from "../page/alerts/hub/view"
import { chainDestinations, chainUuid } from "../page/alerts/shared/escalation-test-fixtures"
import {
	mixedTargetChain,
	ONCALL_NOW,
	oncallMembers,
	populatedSchedules,
} from "../page/alerts/shared/oncall-test-fixtures"
import { hubAt, incidentRow, ORG, ruleRow } from "../page/kit/alert-test-rows"
import type { PageContext } from "../page/contract"
import type { Resources } from "../platform/resources"

// `/lab/oncall`: on-call schedules in the hub (the On-call tab and the inbox's "On call now"
// strip) and the chain dialog with people and schedules. `?state=` picks one. A schedule's page
// is `/lab/schedule`; an incident's timeline with pages is `/lab/incident?item=paged`.

export const LabState = Schema.Literals(["schedules-empty", "schedules", "strip", "chain-dialog"])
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
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotHubMessage: { message: HubMessage.Message },
})
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>
type Step<PM, PS> = Readonly<{ model: PM; commands?: ReadonlyArray<Command.Command<PS, never, Resources>> }>

/** The viewer reads UTC. */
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

export const init = (flags: Flags): Return => {
	const hub = hubFor(flags.state)
	return {
		model: { state: flags.state, hub: hub.model },
		commands: Command.mapMessages(hub.commands ?? [], (message) => Message.GotHubMessage({ message })),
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
	})

export const breadcrumbs = (model: Model) => hubBreadcrumbs(model.hub)

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "lab-oncall-hub",
		model: model.hub,
		view: hubView,
		viewInputs: { context: CONTEXT },
		toParentMessage: (message: HubMessage.Message) => Message.GotHubMessage({ message }),
	})
