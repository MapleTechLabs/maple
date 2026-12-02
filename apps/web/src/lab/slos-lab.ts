import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { sloRuleName } from "@maple/domain/slo"
import { Effect, Option, Result, Schema, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as HubMessage from "../page/alerts/hub/message"
import * as HubModel from "../page/alerts/hub/model"
import * as HubUpdate from "../page/alerts/hub/update"
import { breadcrumbs as hubBreadcrumbs, view as hubView } from "../page/alerts/hub/view"
import {
	budgetIncidentRow,
	burnIncidentRow,
	checkoutSlo,
	lowTargetSlo,
	searchSlo,
	sloStatus,
	sloUuid,
} from "../page/alerts/shared/slo-test-fixtures"
import { hubAt, NOW, ORG } from "../page/kit/alert-test-rows"
import type { PageContext } from "../page/contract"
import type { Resources } from "../platform/resources"

// `/lab/slos`: the SLOs tab over fixtures (the SLO page is `/lab/slo`, the form `/lab/slo-form`).
// `?state=` picks tab-empty or tab.

export const LabState = Schema.Literals(["tab-empty", "tab"])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "tab",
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

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const GRANTS = Policy.grantsOf(["org:engineer"])

/** The pages' reads and writes are dropped: the fixture is all the data there is. */
const keepLocal = <M>(commands: ReadonlyArray<Command.Command<M, never, Resources>> | undefined) =>
	Arr.filter(commands ?? [], (command) => !/^(Fetch|Toggle|Delete|Save|Read)/.test(command.name))

const fold = <PM, PS>(
	model: PM,
	messages: ReadonlyArray<PS>,
	step: (model: PM, message: PS) => { readonly model: PM },
): PM => Arr.reduce(messages, model, (current, message) => step(current, message).model)

const INCIDENT = burnIncidentRow()

const PAYMENTS_RULE = "0199a002-0000-7000-8000-00000000000a"
const PAYMENTS = checkoutSlo({
	id: sloUuid(3),
	name: "Payments webhooks",
	alert_rule_id: PAYMENTS_RULE,
	service_name: "payments",
	environments: ["production", "eu-production"],
	sli: { type: "latency", threshold_ms: 1000 },
	target_percent: 99,
	window_days: 7,
})
const LOW_TARGET = lowTargetSlo()
/** Its environment is a typo for `production`, so it counts nothing. */
const SIGNUP = checkoutSlo({
	id: sloUuid(5),
	name: "Signup flow",
	alert_rule_id: "0199a002-0000-7000-8000-00000000000b",
	service_name: "signup",
	environments: ["prod"],
})

/** The tab's open incidents: a burn on two SLOs, and the payments SLO's spent budget alone. */
const HUB_INCIDENTS = [
	INCIDENT,
	budgetIncidentRow({ rule_id: PAYMENTS_RULE, rule_name: sloRuleName(PAYMENTS.name) }),
	burnIncidentRow({
		id: "0199a003-0000-7000-8000-000000000003",
		rule_id: LOW_TARGET.alert_rule_id ?? "",
		rule_name: sloRuleName(LOW_TARGET.name),
		threshold: 8,
		last_observed_value: 8.3,
	}),
]

const hubFor = (state: LabState) => {
	const entered = HubUpdate.init(hubAt({ tab: "slos" }), CONTEXT).model
	const rows =
		state === "tab-empty"
			? []
			: [
					{ slo: checkoutSlo(), status: sloStatus("burning") },
					{
						slo: searchSlo(),
						status: sloStatus("healthy", { sloId: sloUuid(2), targetPercent: 99.5 }),
					},
					{
						slo: PAYMENTS,
						status: sloStatus("exhausted", { sloId: sloUuid(3), targetPercent: 99 }),
					},
					{
						slo: LOW_TARGET,
						status: sloStatus("capped", { sloId: LOW_TARGET.id, targetPercent: 90 }),
					},
					{ slo: SIGNUP, status: sloStatus("no-data", { sloId: SIGNUP.id }) },
				]
	return fold(
		entered,
		[
			HubMessage.Message.ReadClock({ nowMs: NOW }),
			HubMessage.Message.CompletedFetchSession({ orgId: ORG, grants: GRANTS }),
			HubMessage.Message.UpdatedIncidents({ orgId: ORG, rows: HUB_INCIDENTS }),
			HubMessage.Message.CompletedFetchSlos({
				key: entered.slos.key ?? "",
				result: Result.succeed(rows),
			}),
		],
		(model, message) => HubUpdate.update(model, message, CONTEXT),
	)
}

export const init = (flags: Flags): Return => ({
	model: { state: flags.state, hub: hubFor(flags.state) },
})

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
		slotId: "lab-slos-hub",
		model: model.hub,
		view: hubView,
		viewInputs: { context: CONTEXT },
		toParentMessage: (message: HubMessage.Message) => Message.GotHubMessage({ message }),
	})
