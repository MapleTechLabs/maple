import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { AlertIncidentNotFoundError, AlertIncidentResolvedError, AlertPersistenceError } from "../alerts"
import {
	AlertComparator,
	AlertNotificationEventType,
	AlertIncidentAckSource,
	AlertIncidentEventType,
	AlertIncidentHoldReason,
	AlertIncidentPageStatus,
	AlertIncidentStatus,
	AlertSeverity,
	AlertSignalType,
} from "../alerts"
import { AlertEscalationRunStatus } from "../escalation-chains"
import { AuthorizationV2 } from "./auth"
import { wireExample, ListOf, ListQuery, Timestamp } from "./envelopes"
import { V2ParameterInvalid } from "./errors"
import { publicError } from "./public-error"
import { UserId } from "@maple/primitives"
import {
	AlertIncidentEventPublicId,
	AlertIncidentPublicId,
	AlertRulePublicId,
	AnomalyIncidentPublicId,
	ErrorIssuePublicId,
	EscalationChainPublicId,
} from "./resource-ids"
import { AlertSilencePublicId } from "./alert-silences"
import { EndpointAccess, requires } from "../endpoint-access"

const alertIncidentExample = {
	id: "inc_tC4d9V79DCDzgbGKhAnff9",
	object: "alert_incident",
	rule_id: "alrt_gU26thvJECdQvu54Ad9jiz",
	rule_name: "Checkout error rate",
	group_key: null,
	signal_type: "error_rate",
	severity: "critical",
	peak_severity: "critical",
	status: "open",
	comparator: "gt",
	threshold: 0.05,
	threshold_upper: null,
	first_triggered_at: "2026-07-15T09:10:00.000Z",
	last_triggered_at: "2026-07-15T09:40:00.000Z",
	resolved_at: null,
	last_observed_value: 0.09,
	last_sample_count: 132,
	dedupe_key: "alrt_gU26thvJECdQvu54Ad9jiz:__total__",
	last_delivered_event_type: "trigger",
	last_notified_at: "2026-07-15T09:10:05.000Z",
	hold_reason: null,
	held_since: null,
	acknowledged_at: "2026-07-15T09:14:02.000Z",
	acknowledged_by: { user_id: "user_2Nk8mXqPfR3yZ1aB4cD5eF6g", name: "Dana Kim" },
	acknowledged_via: "slack",
	first_acknowledged_at: "2026-07-15T09:14:02.000Z",
	error_issue_id: null,
	escalation: {
		chain_id: "esc_gQtGH2s65G6a7sJmuayXL6",
		chain_name: "Checkout on-call",
		status: "acknowledged",
		step: 2,
		step_count: 3,
		pass: 1,
		pass_count: 2,
		steps_sent: 1,
		next_step_at: null,
		next_step_people: [],
	},
	silence_id: null,
	silenced_at: null,
} as const

const V2AlertIncidentActor = Schema.Struct({
	user_id: Schema.NullOr(UserId).annotate({
		description: "The Maple user, or `null` for a chat account not linked to one.",
	}),
	name: Schema.NullOr(Schema.String).annotate({
		description: "Display name as the source reported it, or `null` when none was available.",
		examples: ["Dana Kim"],
	}),
}).annotate({ identifier: "AlertIncidentActor", title: "Alert incident actor" })

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const V2AlertIncidentEscalation = Schema.Struct({
	chain_id: EscalationChainPublicId.annotate({
		description:
			"The escalation chain (`esc_…`) the run walks. It may since have been edited or deleted.",
	}),
	chain_name: Schema.String.annotate({
		description: "The chain's name when the run started.",
		examples: ["Checkout on-call"],
	}),
	status: AlertEscalationRunStatus.annotate({
		description:
			"`active` waits on `next_step_at`; `acknowledged` is paused until the incident is unacknowledged; `resolved`, `exhausted` (every step and repeat sent) and `superseded` (a higher tier started its own chain) have ended.",
		examples: ["active"],
	}),
	step: Count.annotate({ description: "The next step to page, from 1.", examples: [2] }),
	step_count: Count.annotate({ description: "Steps in the chain the run started with.", examples: [3] }),
	pass: Count.annotate({ description: "The pass the next step belongs to, from 1.", examples: [1] }),
	pass_count: Count.annotate({
		description: "Passes over the chain in all: its repeat count plus one.",
		examples: [2],
	}),
	steps_sent: Count.annotate({ description: "Steps paged so far, across passes.", examples: [1] }),
	next_step_at: Schema.NullOr(Timestamp).annotate({
		description: "When the next step pages, or `null` while paused or once the run has ended.",
	}),
	next_step_people: Schema.optionalKey(
		Schema.Array(V2AlertIncidentActor).annotate({
			description:
				"Who the next step would page if it ran now: the people it names and whoever its on-call schedules have on call. Empty while `next_step_at` is `null`, when the step only notifies destinations, and when its schedules have nobody on call (the run then moves straight on to the step after).",
		}),
	),
}).annotate({
	identifier: "AlertIncidentEscalation",
	title: "Alert incident escalation",
	description: "How far the incident's latest escalation chain run has got.",
})
export type V2AlertIncidentEscalation = typeof V2AlertIncidentEscalation.Type

// v2 wire schemas are annotated `Schema.Struct`s (not `Schema.Class`) — see the
// note in api-keys.ts.
export const V2AlertIncident = Schema.Struct({
	id: AlertIncidentPublicId,
	object: Schema.Literal("alert_incident").annotate({
		description: 'The object type — always `"alert_incident"`.',
		examples: ["alert_incident"],
	}),
	rule_id: AlertRulePublicId.annotate({
		description: "The alert rule (`alrt_…`) that opened this incident.",
	}),
	rule_name: Schema.String.annotate({
		description: "Name of the rule at the time the incident was recorded.",
		examples: ["Checkout error rate"],
	}),
	group_key: Schema.NullOr(Schema.String).annotate({
		description: "The breaching group for grouped rules, or `null` for ungrouped rules.",
	}),
	signal_type: AlertSignalType.annotate({
		description: "The signal the rule measures.",
		examples: ["error_rate"],
	}),
	severity: AlertSeverity.annotate({
		description:
			"Current severity: `warning` or `critical`. Moves when a rule with severity tiers escalates or de-escalates.",
		examples: ["critical"],
	}),
	peak_severity: Schema.NullOr(AlertSeverity).annotate({
		description: "Highest severity the incident reached, or `null` on incidents opened before tiers.",
		examples: ["critical"],
	}),
	status: AlertIncidentStatus.annotate({
		description:
			"`open` while the breach persists; `resolved` once enough consecutive healthy checks are observed, or when someone resolves it by hand.",
		examples: ["open"],
	}),
	comparator: AlertComparator,
	threshold: Schema.Number.annotate({
		description: "The rule threshold at the time the incident opened.",
		examples: [0.05],
	}),
	threshold_upper: Schema.NullOr(Schema.Number),
	first_triggered_at: Timestamp.annotate({ description: "When the incident opened." }),
	last_triggered_at: Timestamp.annotate({ description: "When the breach was most recently observed." }),
	resolved_at: Schema.NullOr(Timestamp).annotate({
		description: "When the incident resolved, or `null` while it is still open.",
	}),
	last_observed_value: Schema.NullOr(Schema.Number).annotate({
		description: "The most recently observed value, or `null`.",
		examples: [0.09],
	}),
	last_sample_count: Schema.NullOr(Schema.Number).annotate({
		description: "Sample count of the most recent observation, or `null`.",
	}),
	dedupe_key: Schema.String.annotate({
		description:
			"Stable identity of the (rule, group) incident stream, used to deduplicate notifications.",
	}),
	last_delivered_event_type: Schema.NullOr(AlertNotificationEventType).annotate({
		description:
			"The most recent notification event delivered for this incident (`trigger`, `resolve`, `renotify`, `test`), or `null`.",
	}),
	last_notified_at: Schema.NullOr(Timestamp).annotate({
		description: "When a notification was last delivered for this incident, or `null`.",
	}),
	hold_reason: Schema.NullOr(AlertIncidentHoldReason).annotate({
		description:
			"Set while an open incident is waiting on telemetry: the breach stopped appearing, but the service's data could not be proven to still be flowing. `volume_collapsed`, `no_data` and `sampling_changed` resolve once telemetry resumes or their hold ceiling elapses; `probe_failed` (Maple could not run the check) has no ceiling and resolves on the next successful check. `null` while firing or once resolved.",
	}),
	held_since: Schema.NullOr(Timestamp).annotate({
		description: "When the current hold began, or `null` when the incident is not held.",
	}),
	acknowledged_at: Schema.NullOr(Timestamp).annotate({
		description:
			"When someone acknowledged this open incident, or `null`. While acknowledged, reminders (`renotify`) pause; an escalation to a higher severity still notifies and clears the acknowledgement. Cleared when the incident resolves.",
	}),
	acknowledged_by: Schema.NullOr(V2AlertIncidentActor).annotate({
		description: "Who acknowledged the incident, or `null` when it is not acknowledged.",
	}),
	acknowledged_via: Schema.NullOr(AlertIncidentAckSource).annotate({
		description:
			"Where the acknowledgement came from (`web`, `api`, `mcp`, `slack`, `discord`, or `mobile` for the Maple app and its widgets), or `null` when not acknowledged.",
		examples: ["slack"],
	}),
	first_acknowledged_at: Schema.NullOr(Timestamp).annotate({
		description:
			"When the incident was first acknowledged, or `null` if it never was. Unlike `acknowledged_at` it is kept after an unacknowledge, an escalation or the resolve, so `first_acknowledged_at - first_triggered_at` is the time to acknowledge.",
	}),
	error_issue_id: Schema.NullOr(ErrorIssuePublicId).annotate({
		description: "The linked error issue (`iss_…`) when the incident was correlated to one, or `null`.",
	}),
	escalation: Schema.NullOr(V2AlertIncidentEscalation).annotate({
		description:
			"The incident's latest escalation chain run, or `null` when its severity tier names no chain.",
	}),
	group_label: Schema.optionalKey(
		Schema.NullOr(Schema.String).annotate({
			description:
				"What to show as the incident's group when `group_key` is not readable, e.g. an anomaly's `checkout (production)`. Absent when the group key is its own label.",
		}),
	),
	labels: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				service: Schema.optionalKey(
					Schema.String.annotate({
						description: "The service the incident is about.",
						examples: ["checkout"],
					}),
				),
				environment: Schema.optionalKey(
					Schema.String.annotate({
						description: "The deployment environment the incident is about.",
						examples: ["production"],
					}),
				),
			}),
		).annotate({
			description:
				"The service and environment the incident is about, for rules whose `group_key` does not say (today `anomaly` rules). Alert silences match `services` and `environments` against these first. Absent when not recorded.",
		}),
	),
	anomaly_incident_id: Schema.optionalKey(
		Schema.NullOr(AnomalyIncidentPublicId).annotate({
			description:
				"`anomaly` rules only: the anomaly incident this alert incident pages on. Absent on other rules.",
		}),
	),
	silence_id: Schema.NullOr(AlertSilencePublicId).annotate({
		description:
			"The alert silence (`sil_…`) that last held back one of this incident's notifications, or `null`.",
	}),
	silenced_at: Schema.NullOr(Timestamp).annotate({
		description:
			"Set while a silenced notification is still owed: the first breaching check after the silence ends sends it and clears this. `null` otherwise.",
	}),
}).annotate({
	identifier: "AlertIncident",
	title: "Alert Incident",
	description:
		"A period during which an alert rule's condition held: opened after enough consecutive breaches, resolved by the scheduler after enough consecutive healthy checks. An open incident can be acknowledged to pause reminders; resolution is scheduler-driven.",
	examples: [wireExample(alertIncidentExample)],
})
export type V2AlertIncident = typeof V2AlertIncident.Type

export const V2AlertIncidentEvent = Schema.Struct({
	id: AlertIncidentEventPublicId,
	object: Schema.Literal("alert_incident_event").annotate({
		description: 'The object type — always `"alert_incident_event"`.',
		examples: ["alert_incident_event"],
	}),
	incident_id: AlertIncidentPublicId,
	type: AlertIncidentEventType.annotate({
		description:
			"`acknowledged` or `unacknowledged` by a person, `ack_cleared` when the scheduler cleared an acknowledgement because the incident escalated to a higher severity, `paged` when an escalation step paged a person (see `page`), or `on_call_gap` when a step's on-call schedule had nobody on call (see `detail`) or the step reached nobody at all, or `resolved` when a person resolved the incident by hand or Maple resolved it (`actor` null, the reason in `detail`: handed to an alert flow, the flow's run ended).",
		examples: ["acknowledged"],
	}),
	actor: Schema.NullOr(V2AlertIncidentActor).annotate({
		description: "Who did it, or `null` for a scheduler-written event.",
	}),
	source: Schema.NullOr(AlertIncidentAckSource).annotate({
		description: "Where it came from, or `null` for a scheduler-written event.",
	}),
	page: Schema.optionalKey(
		Schema.Struct({
			user_id: UserId.annotate({ description: "The member paged." }),
			name: Schema.NullOr(Schema.String).annotate({
				description: "Their display name, or `null` when the member directory could not name them.",
			}),
			channel: Schema.String.annotate({
				description:
					"`email`, `push` (the person's phones, through the Maple app), or the chat platform of the direct message (`slack`, `discord`).",
				examples: ["email"],
			}),
			status: AlertIncidentPageStatus.annotate({
				description:
					"`sent`; `queued` or `sending` while on its way; `failed` when the channel refused it; `skipped` when the incident was acknowledged or resolved first.",
			}),
			error_message: Schema.NullOr(Schema.String).annotate({
				description:
					"Why a `failed` or `skipped` page was not delivered; on a `queued` page, why the last attempt failed before the retry.",
			}),
		}).annotate({ description: "Set on a `paged` event. Never carries the address." }),
	),
	detail: Schema.optionalKey(
		Schema.String.annotate({
			description:
				"Set on an `on_call_gap` event that is about schedules: the names of those that had nobody on call. Absent when the step reached nobody for another reason (its destinations are disabled, its people have left). On a `resolved` event with no actor, why Maple resolved it (handed to an alert flow, the flow's run ended).",
			examples: ["Checkout primary"],
		}),
	),
	created_at: Timestamp,
}).annotate({
	identifier: "AlertIncidentEvent",
	title: "Alert Incident Event",
	description: "One entry in an alert incident's activity log, oldest first.",
})
export type V2AlertIncidentEvent = typeof V2AlertIncidentEvent.Type

const AlertIncidentEventList = Schema.Struct({
	object: Schema.Literal("list"),
	data: Schema.Array(V2AlertIncidentEvent),
}).annotate({
	identifier: "AlertIncidentEventList",
	title: "Alert incident event list",
	description: "An incident's activity, oldest first.",
})

const IncidentsQuery = Schema.Struct({
	...ListQuery.fields,
	status: Schema.optional(
		AlertIncidentStatus.annotate({
			description: "Only return incidents with this status (`open` or `resolved`).",
			examples: ["open"],
		}),
	),
	rule_id: Schema.optional(
		AlertRulePublicId.annotate({
			description: "Only return incidents opened by this alert rule (`alrt_…`).",
		}),
	),
	acknowledged: Schema.optional(
		Schema.Literals(["true", "false"]).annotate({
			description:
				"`true` for open incidents someone has acknowledged, `false` for open incidents nobody has. Implies `status=open`.",
			examples: ["false"],
		}),
	),
	paged: Schema.optional(
		Schema.Literal("me").annotate({
			description:
				"`me` for incidents an escalation step paged the calling user for, on any channel that delivered: with an API key, the user who created the key. Combine with `status=open` for what is paging you now.",
			examples: ["me"],
		}),
	),
}).annotate({
	identifier: "AlertIncidentListQuery",
	title: "Alert incident list query",
	description: "Pagination plus optional status / rule filters.",
})

const alertPersistence = publicError(AlertPersistenceError)
const alertIncidentNotFound = publicError(AlertIncidentNotFoundError)
const alertIncidentResolved = publicError(AlertIncidentResolvedError)

const AlertIncidentList = ListOf(V2AlertIncident).annotate({
	identifier: "AlertIncidentList",
	title: "Alert incident list",
	description: "A cursor-paginated page of alert incidents.",
})

export class V2AlertIncidentsApiGroup extends HttpApiGroup.make("alertIncidents")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: IncidentsQuery,
			success: AlertIncidentList,
			error: [V2ParameterInvalid.schema, alertPersistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "listAlertIncidents",
				summary: "List alert incidents",
				description:
					"Returns your organization's alert incidents, most recently triggered first, optionally filtered by `status`, `rule_id`, `acknowledged` or `paged`. Cursor-paginated. Requires the `alerts:read` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: AlertIncidentPublicId },
			success: V2AlertIncident,
			error: [alertIncidentNotFound, alertPersistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getAlertIncident",
				summary: "Retrieve an alert incident",
				description:
					"Returns a single alert incident by its `inc_…` ID. Requires the `alerts:read` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("acknowledge", "/:id/acknowledge", {
			params: { id: AlertIncidentPublicId },
			success: V2AlertIncident,
			error: [alertIncidentNotFound, alertIncidentResolved, alertPersistence],
		})
			.annotate(EndpointAccess, requires("incidents:respond"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "acknowledgeAlertIncident",
					summary: "Acknowledge an alert incident",
					description:
						"Marks an open incident as acknowledged by the calling user, which pauses reminders until it is unacknowledged, escalates to a higher severity, or resolves. Acknowledging an already acknowledged incident changes nothing and returns it. Fails with 409 on a resolved incident. Requires the `alerts:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("unacknowledge", "/:id/unacknowledge", {
			params: { id: AlertIncidentPublicId },
			success: V2AlertIncident,
			error: [alertIncidentNotFound, alertIncidentResolved, alertPersistence],
		})
			.annotate(EndpointAccess, requires("incidents:respond"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "unacknowledgeAlertIncident",
					summary: "Unacknowledge an alert incident",
					description:
						"Clears an open incident's acknowledgement, so reminders resume: one that came due while it was acknowledged is sent on the next check. Fails with 409 on a resolved incident. Requires the `alerts:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("resolve", "/:id/resolve", {
			params: { id: AlertIncidentPublicId },
			success: V2AlertIncident,
			error: [alertIncidentNotFound, alertIncidentResolved, alertPersistence],
		})
			.annotate(EndpointAccess, requires("incidents:respond"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "resolveAlertIncident",
					summary: "Resolve an alert incident",
					description:
						"Resolves an open incident by hand and sends the all-clear to every destination it notified. If the rule still breaches, it opens no new incident for this group until a check reads healthy or reads no data, and for a day at most, so a resolve is not undone a minute later. Fails with 409 on an incident that is already resolved. Requires the `alerts:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("listEvents", "/:id/events", {
			params: { id: AlertIncidentPublicId },
			success: AlertIncidentEventList,
			error: [alertIncidentNotFound, alertPersistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "listAlertIncidentEvents",
				summary: "List an alert incident's events",
				description:
					"Returns the incident's acknowledgement history, oldest first, up to its 500 most recent entries. Requires the `alerts:read` scope.",
			}),
		),
	)
	.prefix("/v2/alerts/incidents")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Alert Incidents",
			description:
				"The incident history produced by your alert rules. Incidents open when a rule breaches for enough consecutive checks and resolve automatically once the signal recovers. An open incident can be acknowledged to pause its reminders, or resolved by hand.",
		}),
	)
	.annotate(EndpointAccess, requires("telemetry:read")) {}
