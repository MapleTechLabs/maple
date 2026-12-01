import * as Policy from "@maple/domain/policy"
import { V2Investigation } from "@maple/domain/http/v2"
import { Array as Arr, Result, Schema } from "effect"
import type { PageContext } from "../page/contract"
import * as Hub from "../page/alerts/hub/update"
import { Message as HubMessage } from "../page/alerts/hub/message"
import * as Dashboards from "../page/dashboards/list/update"
import { Message as DashboardsMessage } from "../page/dashboards/list/message"
import type { ListDashboard } from "../page/dashboards/list/model"
import * as Investigations from "../page/investigations/list/update"
import { Message as InvestigationsMessage } from "../page/investigations/list/message"
import { hubAt, incidentRow, NOW, ORG, ruleId, ruleRow, stateRow } from "../page/kit/alert-test-rows"
import { VERDICT_LAB_CASES } from "./verdict-fixture"

// `/lab/list-keys`: each list page's Model as its reads would leave it, over a handful of fixture rows.

/** Feeds `messages` through a page's update, keeping only the Model. */
const fold = <Model, Message>(
	entered: Model,
	update: (model: Model, message: Message) => { readonly model: Model },
	messages: (model: Model) => ReadonlyArray<Message>,
): Model => Arr.reduce(messages(entered), entered, (model, message) => update(model, message).model)

const BASE_INVESTIGATION = Arr.getUnsafe(VERDICT_LAB_CASES, 0).investigation
const decodeInvestigationId = Schema.decodeSync(V2Investigation.fields.id)

/** A diagnosed investigation; a later `minute` lists it higher. */
const investigation = (n: number, title: string, minute: number): V2Investigation => ({
	...BASE_INVESTIGATION,
	id: decodeInvestigationId(`${n}${n}${n}${n}${n}${n}${n}${n}-1111-4111-8111-111111111111`),
	snapshot: { ...BASE_INVESTIGATION.snapshot, title },
	updated_at: `2026-10-01T11:${minute}:00.000Z`,
})

const INVESTIGATIONS = [
	investigation(4, "TimeoutError: payment capture exceeded 30s", 52),
	investigation(5, "Checkout p95 latency doubled after deploy 4f2c1a", 41),
	investigation(6, "Search index lag over 5 minutes", 30),
	investigation(7, "Export job retries exhausted", 18),
]

export const investigationsFixture = (context: PageContext) => {
	const step = (model: Parameters<typeof Investigations.update>[0], message: InvestigationsMessage) =>
		Investigations.update(model, message, context)
	return fold(Investigations.init({ search: {} }, context).model, step, (model) => [
		InvestigationsMessage.ReadClock({ nowMs: NOW }),
		InvestigationsMessage.CompletedReadGrants({
			orgId: context.orgId,
			grants: Policy.grantsOf(["org:engineer"]),
		}),
		InvestigationsMessage.CompletedFetchFirstPage({
			key: model.firstPage.key ?? "",
			result: Result.succeed({ data: INVESTIGATIONS, hasMore: false, nextCursor: null }),
		}),
		InvestigationsMessage.CompletedLoadSignalPresence({
			result: Result.succeed({ traces: { status: "present", lastSeenMs: null } }),
		}),
	])
}

const dashboard = (id: string, name: string, description: string, day: number): ListDashboard => ({
	id,
	name,
	description,
	tags: [],
	widgetCount: 8,
	readsShort: "Traces · Errors",
	readsFull: "Traces · Errors",
	glyph: "PulseIcon",
	createdAt: "2026-09-01T12:00:00.000Z",
	updatedAt: `2026-09-${day}T12:00:00.000Z`,
})

const DASHBOARDS = [
	dashboard("dash_platform", "Platform overview", "Cross-service health.", 30),
	dashboard("dash_payment", "Payment service health", "Capture latency and declines.", 28),
	dashboard("dash_checkout", "Checkout funnel", "Cart to order, step by step.", 25),
	dashboard("dash_search", "Search quality", "Latency, zero results and index lag.", 21),
	dashboard("dash_queues", "Queues and workers", "Depth, age and retries.", 14),
]

export const dashboardsFixture = (context: PageContext) => {
	const step = (model: Parameters<typeof Dashboards.update>[0], message: DashboardsMessage) =>
		Dashboards.update(model, message, context)
	return fold(Dashboards.init({ search: {} }, context).model, step, () => [
		DashboardsMessage.CompletedFetchSession({
			orgId: context.orgId,
			grants: Policy.grantsOf(["org:engineer"]),
		}),
		DashboardsMessage.CompletedReadClock({ nowMs: NOW, locale: "en-US" }),
		DashboardsMessage.CompletedLoadPreferences({ favorites: ["dash_payment"], sort: "updated" }),
		DashboardsMessage.UpdatedDashboards({ orgId: context.orgId, dashboards: DASHBOARDS }),
	])
}

const incident = (n: number, rule_name: string, fields: Parameters<typeof incidentRow>[0] = {}) =>
	incidentRow({
		id: `0199a003-0000-7000-8000-00000000000${n}`,
		rule_id: ruleId(n),
		incident_key: `rule-${n}:all`,
		dedupe_key: `rule-${n}:all`,
		rule_name,
		...fields,
	})

export const alertsFixture = (context: PageContext) => {
	const step = (model: Parameters<typeof Hub.update>[0], message: HubMessage) =>
		Hub.update(model, message, context)
	return fold(Hub.init(hubAt({}), context).model, step, () => [
		HubMessage.ReadClock({ nowMs: NOW }),
		HubMessage.UpdatedRules({ orgId: ORG, rows: Arr.map([1, 2, 3, 4], (n) => ruleRow(n)) }),
		HubMessage.UpdatedRuleStates({ orgId: ORG, rows: Arr.map([1, 2, 3, 4], (n) => stateRow(n)) }),
		HubMessage.UpdatedIncidents({
			orgId: ORG,
			rows: [
				incident(1, "Payment p95 latency"),
				incident(2, "Checkout p95 latency", { severity: "warning", last_observed_value: 912 }),
				incident(3, "Search p95 latency", { severity: "warning", last_observed_value: 860 }),
				incident(4, "Orders p95 latency", { hold_reason: "no_data" }),
			],
		}),
		HubMessage.UpdatedDestinations({ orgId: ORG, rows: [] }),
		HubMessage.CompletedFetchSession({ orgId: ORG, grants: Policy.grantsOf(["org:engineer"]) }),
	])
}
