import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { Effect, Option, Result, Schema, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as HubMessage from "../page/alerts/hub/message"
import * as HubModel from "../page/alerts/hub/model"
import * as HubUpdate from "../page/alerts/hub/update"
import { breadcrumbs as hubBreadcrumbs, view as hubView } from "../page/alerts/hub/view"
import { chainDestinations, chainOf, populatedChains } from "../page/alerts/shared/escalation-test-fixtures"
import { memberId, membersWithAnalysts } from "../page/alerts/shared/oncall-test-fixtures"
import { hubAt, NOW, ORG, ruleId, ruleRow } from "../page/kit/alert-test-rows"
import type { PageContext } from "../page/contract"
import type { Resources } from "../platform/resources"
import { keepLocal } from "./local-commands"

// `/lab/escalation`: escalation chains in the Routing tab over fixtures (the incident rail is in
// `/lab/incident`, a rule tier's chain picker in `/lab/rule-editor?item=edit-open`). `?state=` picks one.

export const LabState = Schema.Literals(["chains-empty", "chains"])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "chains",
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

const CONTEXT: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const GRANTS = Policy.grantsOf(["org:engineer"])
const RULES = [
	ruleRow(1, { name: "Checkout error rate" }),
	ruleRow(2, { name: "Checkout p95 latency" }),
	ruleRow(3, { name: "Payments webhook failures" }),
]

/** A chain that pages people by name, two of them on a role that cannot respond to incidents. */
const PEOPLE_CHAIN = chainOf({
	n: 4,
	name: "Data platform",
	steps: [
		{ destinations: [1], users: [memberId(5), memberId(6)], wait: 10 },
		{ destinations: [], users: [memberId(0)], wait: 20 },
	],
})

/** Runs messages through a page's update, keeping the local commands (a dialog's open animation). */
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
	const entered = HubUpdate.init(hubAt({ tab: "routing" }), CONTEXT).model
	const chains =
		state === "chains-empty" ? [] : [...populatedChains([ruleId(1), ruleId(2), ruleId(3)]), PEOPLE_CHAIN]
	const base = [
		HubMessage.Message.ReadClock({ nowMs: NOW }),
		HubMessage.Message.CompletedFetchSession({ orgId: ORG, grants: GRANTS }),
		HubMessage.Message.UpdatedDestinations({ orgId: ORG, rows: chainDestinations }),
		HubMessage.Message.UpdatedRules({ orgId: ORG, rows: RULES }),
		HubMessage.Message.CompletedFetchMembers({ result: Result.succeed(membersWithAnalysts) }),
		HubMessage.Message.CompletedFetchRoutingDeliveries({
			key: entered.routingDeliveries.key ?? "",
			result: Result.succeed([]),
		}),
		HubMessage.Message.CompletedFetchChains({
			key: entered.chains.key ?? "",
			result: Result.succeed(chains),
		}),
	]
	return fold({ model: entered }, base, hubStep)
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
		slotId: "lab-escalation-hub",
		model: model.hub,
		view: hubView,
		viewInputs: { context: CONTEXT },
		toParentMessage: (message: HubMessage.Message) => Message.GotHubMessage({ message }),
	})
