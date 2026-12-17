import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { SmartAlertsShadowDecisionKind } from "../../smart-alerts-shadow"
import { SmartAlertsShadowPersistenceError } from "../smart-alerts-shadow"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp, wireExample } from "./envelopes"
import { V2ParameterInvalid } from "./errors"
import { publicError } from "./public-error"

const count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))

export const V2SmartAlertsShadowStatus = Schema.Literals([
	"waiting",
	"warming_up",
	"scoring",
	"stalled",
]).annotate({
	identifier: "SmartAlertsShadowStatus",
	title: "Smart Alerts shadow status",
	description:
		"`waiting`: nothing has been scored for the organization yet. `warming_up`: history is still being collected, so nothing is decided. `scoring`: decisions are being made. `stalled`: no report for over ten minutes.",
})
export type V2SmartAlertsShadowStatus = typeof V2SmartAlertsShadowStatus.Type

export const V2SmartAlertsShadowDecisionCounts = Schema.Struct({
	page: count.annotate({ description: "Pages it would have sent." }),
	update: count.annotate({ description: "Updates it would have added to an open page." }),
	warn: count.annotate({ description: "Warnings it would have raised without paging." }),
	held: count.annotate({ description: "Signals it held back." }),
	database_review: count.annotate({ description: "Database signals it would have put up for review." }),
	recurrence_review: count.annotate({
		description: "Recurring signals it would have put up for review.",
	}),
	diagnostic: count.annotate({ description: "Notes about its own scoring." }),
}).annotate({
	identifier: "SmartAlertsShadowDecisionCounts",
	title: "Smart Alerts shadow decision counts",
	description: "Stored decisions by kind. Decisions are kept for 30 days.",
})

export const V2SmartAlertsShadow = Schema.Struct({
	object: Schema.Literal("smart_alerts_shadow").annotate({
		description: 'The object type, always `"smart_alerts_shadow"`.',
	}),
	status: V2SmartAlertsShadowStatus,
	processed_through: Schema.NullOr(Timestamp).annotate({
		description: "End of the last minute that was scored. Null while `waiting`.",
	}),
	warmup_minutes: count.annotate({
		description: "Minutes of history collected so far, up to `warmup_required_minutes`.",
	}),
	warmup_required_minutes: count.annotate({
		description: "Minutes of history needed before anything is decided.",
	}),
	version: Schema.NullOr(Schema.String).annotate({
		description: "Version of the model that sent the last report. Null while `waiting`.",
	}),
	reported_at: Schema.NullOr(Timestamp).annotate({
		description: "When the last report arrived. Null while `waiting`.",
	}),
	decision_counts: V2SmartAlertsShadowDecisionCounts,
}).annotate({
	identifier: "SmartAlertsShadow",
	title: "Smart Alerts shadow",
	description:
		"Where Smart Alerts shadow mode stands for the organization. Shadow mode scores telemetry and records what it would have done; it notifies nobody.",
	examples: [
		wireExample({
			object: "smart_alerts_shadow",
			status: "scoring",
			processed_through: "2026-12-17T00:12:00.000Z",
			warmup_minutes: 120,
			warmup_required_minutes: 120,
			version: "25.0.0-shadow.1",
			reported_at: "2026-12-17T00:14:07.000Z",
			decision_counts: {
				page: 0,
				update: 0,
				warn: 5,
				held: 9,
				database_review: 9,
				recurrence_review: 0,
				diagnostic: 2,
			},
		}),
	],
})
export type V2SmartAlertsShadow = typeof V2SmartAlertsShadow.Type

export const V2SmartAlertsShadowDecision = Schema.Struct({
	object: Schema.Literal("smart_alerts_shadow.decision").annotate({
		description: 'The object type, always `"smart_alerts_shadow.decision"`.',
	}),
	minute: Timestamp.annotate({ description: "Start of the minute the decision is about." }),
	decision: SmartAlertsShadowDecisionKind.annotate({
		description:
			"What shadow mode would have done: `page`, `update` an open page, `warn` without paging, hold the signal back (`held`), put it up for review (`database_review`, `recurrence_review`), or note something about its own scoring (`diagnostic`).",
	}),
	service_name: Schema.String.annotate({ description: "The service the decision is about." }),
	reason: Schema.String.annotate({ description: "Why, as the model reported it. May be empty." }),
	recorded_at: Timestamp.annotate({ description: "When the decision was stored." }),
}).annotate({
	identifier: "SmartAlertsShadowDecision",
	title: "Smart Alerts shadow decision",
	description: "One thing Smart Alerts shadow mode would have done. Nothing was sent.",
	examples: [
		wireExample({
			object: "smart_alerts_shadow.decision",
			minute: "2026-12-17T00:11:00.000Z",
			decision: "warn",
			service_name: "checkout-api",
			reason: "database_latency",
			recorded_at: "2026-12-17T00:14:07.000Z",
		}),
	],
})
export type V2SmartAlertsShadowDecision = typeof V2SmartAlertsShadowDecision.Type

export const V2SmartAlertsShadowDecisionsListQuery = Schema.Struct({
	...ListQuery.fields,
	decision: Schema.optional(
		SmartAlertsShadowDecisionKind.annotate({ description: "Only decisions of this kind." }),
	),
}).annotate({
	identifier: "SmartAlertsShadowDecisionsListQuery",
	title: "Smart Alerts shadow decisions list query",
	description: "Pagination plus an optional filter by decision kind.",
})
export type V2SmartAlertsShadowDecisionsListQuery = typeof V2SmartAlertsShadowDecisionsListQuery.Type

const persistence = publicError(SmartAlertsShadowPersistenceError)

const SmartAlertsShadowDecisionList = ListOf(V2SmartAlertsShadowDecision).annotate({
	identifier: "SmartAlertsShadowDecisionList",
	title: "Smart Alerts shadow decision list",
	description: "A cursor-paginated page of shadow decisions, newest minute first.",
})

export class V2SmartAlertsApiGroup extends HttpApiGroup.make("smartAlerts")
	.add(
		HttpApiEndpoint.get("getShadow", "/shadow", {
			success: V2SmartAlertsShadow,
			error: persistence,
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getSmartAlertsShadow",
				summary: "Retrieve Smart Alerts shadow status",
				description:
					"Returns where Smart Alerts shadow mode stands for your organization and how many decisions of each kind are stored. An organization the worker has never reported for reads `waiting` with no decisions. What was stored before an organization left the pilot stays readable until it expires, with status `stalled`. Readable with a session or an unrestricted API key.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("listShadowDecisions", "/shadow/decisions", {
			query: V2SmartAlertsShadowDecisionsListQuery,
			success: SmartAlertsShadowDecisionList,
			error: [V2ParameterInvalid.schema, persistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "listSmartAlertsShadowDecisions",
				summary: "List Smart Alerts shadow decisions",
				description:
					"Returns what Smart Alerts shadow mode would have done, newest minute first, with an optional filter by kind. Cursor-paginated. Decisions are kept for 30 days. Readable with a session or an unrestricted API key.",
			}),
		),
	)
	.prefix("/v2/smart_alerts")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Smart Alerts",
			description:
				"Smart Alerts shadow mode: what the model would have paged, warned about or held back, recorded without notifying anyone.",
		}),
	) {}
