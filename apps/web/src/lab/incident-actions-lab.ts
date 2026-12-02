import { OrgId } from "@maple/domain"
import { AlertRuleId } from "@maple/primitives"
import { Effect, Option, Schema, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as RuleMessage from "../page/alerts/rule/message"
import * as RuleModel from "../page/alerts/rule/model"
import * as RuleUpdate from "../page/alerts/rule/update"
import { breadcrumbsOf as ruleBreadcrumbs, view as ruleView } from "../page/alerts/rule/view"
import { destinationRow, incidentRow, NOW, ORG, ruleId, ruleRow, stateRow } from "../page/kit/alert-test-rows"
import type { PageContext } from "../page/contract"
import type { Resources } from "../platform/resources"

// `/lab/incident-actions`: a rule's History tab with time to acknowledge, over fixtures. The incident
// page itself moved to Effect UI: `/lab/incident`.

export const LabState = Schema.Literals(["rule-history"])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "rule-history",
	),
}))

export const Model = Schema.Struct({
	state: LabState,
	rule: RuleModel.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotRuleMessage: { message: RuleMessage.Message },
})
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const iso = (msBefore: number) => new Date(NOW - msBefore).toISOString()
const RULE = ruleRow(2, { name: "Checkout p95 latency", service_names_json: ["checkout"] })
const RULE_ID = Schema.decodeSync(AlertRuleId)(ruleId(2))

/** The pages' reads and writes are dropped: the fixture is all the data there is. */
const keepLocal = <M>(commands: ReadonlyArray<Command.Command<M, never, Resources>> | undefined) =>
	Arr.filter(
		commands ?? [],
		(command) => !/^(Fetch|Set|Resolve|Track|Create|Toggle|Delete|Save|Read)/.test(command.name),
	)

const fold = <PM, PS>(
	model: PM,
	messages: ReadonlyArray<PS>,
	step: (model: PM, message: PS) => { readonly model: PM },
): PM => Arr.reduce(messages, model, (current, message) => step(current, message).model)

/** Dana acknowledged it four minutes after it opened. */
const ACKNOWLEDGED = incidentRow({
	rule_name: RULE.name,
	acknowledged_at: iso(106 * MINUTE),
	acknowledged_by_name: "Dana Kim",
	acknowledged_via: "web",
	first_acknowledged_at: iso(106 * MINUTE),
})
/** A rule's past incidents: acknowledged fast, acknowledged late, and never acknowledged. */
const HISTORY = [
	ACKNOWLEDGED,
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000002",
		rule_name: RULE.name,
		status: "resolved",
		first_triggered_at: iso(26 * HOUR),
		resolved_at: iso(25 * HOUR),
		first_acknowledged_at: iso(26 * HOUR - 40 * 1000),
		last_observed_value: 1210,
	}),
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000003",
		rule_name: RULE.name,
		status: "resolved",
		first_triggered_at: iso(3 * 24 * HOUR),
		resolved_at: iso(3 * 24 * HOUR - 2 * HOUR),
		first_acknowledged_at: iso(3 * 24 * HOUR - 65 * MINUTE),
		last_observed_value: 2390,
	}),
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000004",
		rule_name: RULE.name,
		status: "resolved",
		first_triggered_at: iso(5 * 24 * HOUR),
		resolved_at: iso(5 * 24 * HOUR - 12 * MINUTE),
		last_observed_value: 905,
	}),
]

const ruleFor = () =>
	fold(
		RuleUpdate.init({ _tag: "AlertRule", ruleId: RULE_ID, search: { tab: "history" } }, CONTEXT).model,
		[
			RuleMessage.Message.CompletedResolveWindow({
				window: { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" },
				nowMs: NOW,
				mode: "Load",
			}),
			RuleMessage.Message.ReadDiagnosisClock({ nowMs: NOW }),
			RuleMessage.Message.UpdatedRules({ orgId: ORG, rows: [RULE] }),
			RuleMessage.Message.UpdatedRuleStates({ orgId: ORG, rows: [stateRow(2)] }),
			RuleMessage.Message.UpdatedIncidents({ orgId: ORG, rows: HISTORY }),
			RuleMessage.Message.UpdatedDestinations({ orgId: ORG, rows: [destinationRow()] }),
		],
		(model, message) => RuleUpdate.update(model, message, CONTEXT),
	)

export const init = (flags: Flags): Return => ({
	model: { state: flags.state, rule: ruleFor() },
	commands: [],
})

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotRuleMessage: ({ message: child }) => {
			const next = RuleUpdate.update(model.rule, child, CONTEXT)
			return {
				model: { ...model, rule: next.model },
				commands: Command.mapMessages(keepLocal(next.commands), (inner) =>
					Message.GotRuleMessage({ message: inner }),
				),
			}
		},
	})

export const breadcrumbs = (model: Model) => ruleBreadcrumbs(model.rule)

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "lab-incident-actions-rule",
		model: model.rule,
		view: ruleView,
		viewInputs: { context: CONTEXT },
		toParentMessage: (message: RuleMessage.Message) => Message.GotRuleMessage({ message }),
	})
