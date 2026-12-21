import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { SmartAlertsEvidence, SmartAlertsShadowDecisionKind } from "../../smart-alerts-shadow"
import { SmartAlertsShadowPersistenceError } from "../smart-alerts-shadow"
import { EndpointAccess, requires } from "../endpoint-access"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp, wireExample } from "./envelopes"
import { V2ParameterInvalid } from "./errors"
import { publicError } from "./public-error"
import { AlertDestinationPublicId } from "./resource-ids"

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
		"Where Smart Alerts stands for the organization. It scores telemetry every minute and records what it decided; it notifies only the destinations in the organization's Smart Alerts settings.",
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
	version: Schema.optionalKey(Schema.String).annotate({
		description: "Worker release that recorded this decision.",
	}),
	evidence: Schema.optionalKey(
		Schema.Struct({
			metric: SmartAlertsEvidence.fields.metric,
			value: SmartAlertsEvidence.fields.value,
			unit: SmartAlertsEvidence.fields.unit,
			baseline: SmartAlertsEvidence.fields.baseline,
			target: SmartAlertsEvidence.fields.target,
			signal: SmartAlertsEvidence.fields.signal,
			window_minutes: SmartAlertsEvidence.fields.windowMinutes,
			sample_count: SmartAlertsEvidence.fields.sampleCount,
		}),
	).annotate({
		description:
			"Observed signal and comparison when supplied by the worker. A held decision keeps its original signal here.",
	}),
	recorded_at: Timestamp.annotate({ description: "When the decision was stored." }),
	notified_at: Schema.NullOr(Timestamp).annotate({
		description:
			"When a destination in the Smart Alerts settings first took the decision. A destination that refused it is tried again until the decision is fifteen minutes old. Null when none took it: no enabled destination was set for its kind, every one refused it, or its kind never notifies.",
	}),
}).annotate({
	identifier: "SmartAlertsShadowDecision",
	title: "Smart Alerts shadow decision",
	description:
		"One thing Smart Alerts decided. It was sent only when `notified_at` is set; otherwise it is what would have happened.",
	examples: [
		wireExample({
			object: "smart_alerts_shadow.decision",
			minute: "2026-12-17T00:11:00.000Z",
			decision: "warn",
			service_name: "checkout-api",
			reason: "database_latency",
			recorded_at: "2026-12-17T00:14:07.000Z",
			notified_at: null,
		}),
	],
})
export type V2SmartAlertsShadowDecision = typeof V2SmartAlertsShadowDecision.Type

export const V2SmartAlertsShadowDecisionsListQuery = Schema.Struct({
	...ListQuery.fields,
	decision: Schema.optional(
		SmartAlertsShadowDecisionKind.annotate({ description: "Only decisions of this kind." }),
	),
	service: Schema.optional(
		Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
			description: "Only decisions for this service.",
		}),
	),
	since: Schema.optional(
		Timestamp.annotate({ description: "Only decisions at or after this ISO-8601 timestamp." }),
	),
	until: Schema.optional(
		Timestamp.annotate({ description: "Only decisions at or before this ISO-8601 timestamp." }),
	),
}).annotate({
	identifier: "SmartAlertsShadowDecisionsListQuery",
	title: "Smart Alerts shadow decisions list query",
	description: "Pagination plus optional filters by decision kind, service, and time window.",
})
export type V2SmartAlertsShadowDecisionsListQuery = typeof V2SmartAlertsShadowDecisionsListQuery.Type

/**
 * How many destinations one kind of decision may notify. It is how many the dispatcher sends to at
 * once, so none of them waits behind another that is slow to answer.
 */
export const SMART_ALERTS_MAX_DESTINATIONS = 5

const destinationIds = Schema.Array(AlertDestinationPublicId).check(
	Schema.isMaxLength(SMART_ALERTS_MAX_DESTINATIONS),
)

export const V2SmartAlertsSettings = Schema.Struct({
	object: Schema.Literal("smart_alerts_settings").annotate({
		description: 'The object type, always `"smart_alerts_settings"`.',
	}),
	page_destination_ids: destinationIds.annotate({
		description:
			"Destinations (`dest_…`) notified when Smart Alerts pages for a service, and for each update on that page. Empty sends nothing.",
	}),
	warning_destination_ids: destinationIds.annotate({
		description:
			"Destinations (`dest_…`) notified for a warning that does not page. Empty sends nothing.",
	}),
	updated_at: Schema.NullOr(Timestamp).annotate({
		description: "When the settings were last saved. Null when they never were.",
	}),
}).annotate({
	identifier: "SmartAlertsSettings",
	title: "Smart Alerts settings",
	description:
		"Where Smart Alerts sends what it decides. With both lists empty it only records its decisions.",
	examples: [
		wireExample({
			object: "smart_alerts_settings",
			page_destination_ids: ["dest_oybbpTBhtSFGShMjjLiCrh"],
			warning_destination_ids: [],
			updated_at: "2026-12-17T10:30:00.000Z",
		}),
	],
})
export type V2SmartAlertsSettings = typeof V2SmartAlertsSettings.Type

export const V2SmartAlertsSettingsParams = Schema.Struct({
	page_destination_ids: V2SmartAlertsSettings.fields.page_destination_ids,
	warning_destination_ids: V2SmartAlertsSettings.fields.warning_destination_ids,
}).annotate({
	identifier: "SmartAlertsSettingsParams",
	title: "Smart Alerts settings params",
	description: "Both lists replace what is stored. A destination may be in both.",
})
export type V2SmartAlertsSettingsParams = typeof V2SmartAlertsSettingsParams.Type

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
					"Returns what Smart Alerts decided, newest minute first, with an optional filter by kind. Cursor-paginated. Decisions are kept for 30 days. Readable with a session or an unrestricted API key.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("getSettings", "/settings", {
			success: V2SmartAlertsSettings,
			error: persistence,
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getSmartAlertsSettings",
				summary: "Retrieve Smart Alerts settings",
				description:
					"Returns where Smart Alerts sends pages and warnings for your organization. A destination that was deleted since the last save is left out. Readable with a session or an unrestricted API key.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.put("updateSettings", "/settings", {
			payload: V2SmartAlertsSettingsParams,
			success: V2SmartAlertsSettings,
			error: [V2ParameterInvalid.schema, persistence],
		})
			.annotate(EndpointAccess, requires("alerts:manage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "updateSmartAlertsSettings",
					summary: "Update Smart Alerts settings",
					description:
						"Replaces where Smart Alerts sends pages and warnings. Every id must be a destination of your organization. A decision made in the fifteen minutes before a destination is added is sent to it, unless every destination set before had already taken it or was being sent it at that moment. Requires `alerts:manage`.",
				}),
			),
	)
	.prefix("/v2/smart_alerts")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Smart Alerts",
			description:
				"Smart Alerts: what the model paged, warned about or held back for each service, and the destinations it notifies. With no destination set it only records.",
		}),
	) {}
