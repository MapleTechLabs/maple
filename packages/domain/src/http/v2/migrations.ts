import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { MigrationId } from "@maple/primitives"
import { Schema } from "effect"
import {
	MigrationActivityTone,
	MigrationActor,
	MigrationAdapterKind,
	MigrationCheckPart,
	MigrationCheckState,
	MigrationConflictError,
	MigrationFileSignal,
	MigrationHistoryDays,
	MigrationHistorySelection,
	MigrationHistorySignal,
	MigrationImportState,
	MigrationInvalidError,
	MigrationItemKind,
	MigrationItemState,
	MigrationNotFoundError,
	MigrationPullRequestPurpose,
	MigrationPullRequestState,
	MigrationScope,
	MigrationRateLimitedError,
	MigrationStep,
	MigrationToolState,
	MigrationUnavailableError,
	MigrationsDisabledError,
} from "../../migration/model"
import { MigrationNextStepCode, MigrationTurn } from "../../migration/next-step"
import {
	AlertForbiddenError,
	AlertPersistenceError,
	AlertRuleDestinationNotFoundError,
	AlertRuleNotFoundError,
	AlertRuleStoredConfigInvalidError,
	AlertValidationError,
} from "../alerts"
import { EndpointAccess, handlerChecks, requires } from "../endpoint-access"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp } from "./envelopes"
import { V2InsufficientPermissions, V2ParameterInvalid } from "./errors"
import { publicErrors } from "./public-error"
import { PublicId, PublicIdPrefixes } from "./public-id"

/** `mig_…` public ID ⇄ internal `MigrationId` (raw UUID). */
export const MigrationPublicId = PublicId(PublicIdPrefixes.migration, MigrationId)
/** `migi_…` public ID ⇄ the internal item id. */
export const MigrationItemPublicId = PublicId(PublicIdPrefixes.migrationItem, Schema.String)

export const V2MigrationNextStep = Schema.Struct({
	step: MigrationStep.annotate({ description: "The step the migration is on." }),
	turn: MigrationTurn.annotate({
		description:
			"Whose turn it is: a `person` acts, the `agent` or `maple` works, `wait` needs only time, `problem` is stuck and `done` is over.",
	}),
	code: MigrationNextStepCode.annotate({ description: "What happens next." }),
	subject: Schema.NullOr(Schema.String).annotate({ description: "The tool or service it is about." }),
	until: Schema.NullOr(Timestamp).annotate({ description: "When a wait ends." }),
}).annotate({
	identifier: "MigrationNextStep",
	title: "Migration next step",
	description: "Whose turn it is.",
})
export type V2MigrationNextStep = typeof V2MigrationNextStep.Type

export const V2MigrationToolSignal = Schema.Struct({
	signal: MigrationFileSignal,
	days: Schema.NullOr(Schema.Number).annotate({ description: "Days of history the tool still holds." }),
	records: Schema.NullOr(Schema.Number),
	bytes: Schema.NullOr(Schema.Number),
	unavailable: Schema.NullOr(Schema.String).annotate({
		description: "Why it can't be imported, or `null` when it can.",
	}),
}).annotate({
	identifier: "MigrationToolSignal",
	title: "Migration tool signal",
	description: "What a tool holds of one signal.",
})
export type V2MigrationToolSignal = typeof V2MigrationToolSignal.Type

export const V2MigrationTool = Schema.Struct({
	object: Schema.Literal("migration_tool"),
	id: Schema.String.annotate({ description: "The tool's short name.", examples: ["sentry"] }),
	name: Schema.String.annotate({ examples: ["Sentry"] }),
	state: MigrationToolState,
	adapter: MigrationAdapterKind.annotate({
		description: "`ready` for an adapter Maple ships, `written` for one the agent wrote to the spec.",
	}),
	signals: Schema.Array(V2MigrationToolSignal),
	note: Schema.NullOr(Schema.String),
	access_url: Schema.NullOr(Schema.String).annotate({
		description: "Where to create the access the agent asks for.",
	}),
}).annotate({
	identifier: "MigrationTool",
	title: "Migration tool",
	description: "A tool the organization moves from.",
})
export type V2MigrationTool = typeof V2MigrationTool.Type

export const V2MigrationService = Schema.Struct({
	object: Schema.Literal("migration_service"),
	name: Schema.String,
	runtime: Schema.NullOr(Schema.String),
	setup_path: Schema.NullOr(Schema.String),
	repository: Schema.NullOr(Schema.String).annotate({ examples: ["acme/shop"] }),
	tools: Schema.Array(Schema.String),
	skipped: Schema.Boolean,
	live_since: Schema.NullOr(Timestamp).annotate({
		description: "When its first production data arrived. Its import ends there.",
	}),
}).annotate({
	identifier: "MigrationService",
	title: "Migration service",
	description: "A service that moves over.",
})
export type V2MigrationService = typeof V2MigrationService.Type

/** One row of the plan's data part: a signal of a tool, what moves and how far it is. */
export const V2MigrationHistory = Schema.Struct({
	object: Schema.Literal("migration_history"),
	tool: Schema.String,
	signal: MigrationHistorySignal,
	available_days: Schema.NullOr(Schema.Number),
	available_records: Schema.NullOr(Schema.Number),
	kept_days: Schema.Number.annotate({
		description:
			"How far back Maple takes this data: the organization's retention, and 28 days for product events. Older days are not imported.",
	}),
	selected_days: MigrationHistoryDays,
	from_day: Schema.NullOr(Schema.String).annotate({
		description: "First UTC day to import, or `null` when nothing is selected or available.",
		examples: ["2026-11-12"],
	}),
	to_day: Schema.NullOr(Schema.String).annotate({
		description: "Last UTC day to import. It moves on until every service is live.",
	}),
	settled: Schema.Boolean.annotate({ description: "Whether `to_day` is final." }),
	days: Schema.Number.annotate({ description: "Days from `from_day` to `to_day`." }),
	uploaded_days: Schema.Number.annotate({ description: "Of these, days the agent has sent completely." }),
	/** Expected for the selected days: counted once uploaded, estimated before. */
	records: Schema.NullOr(Schema.Number),
	bytes: Schema.NullOr(Schema.Number),
	uploaded_records: Schema.Number,
	imported_records: Schema.Number,
	cut_records: Schema.Number.annotate({
		description:
			"Left out because Maple has them already, from the service itself or an earlier migration.",
	}),
	refused_records: Schema.Number,
	usage_usd: Schema.NullOr(Schema.Number).annotate({
		description:
			"What it adds at Maple's normal rates, before the plan's included amounts. `null` until its size is known.",
	}),
	unavailable: Schema.NullOr(Schema.String),
}).annotate({
	identifier: "MigrationHistory",
	title: "Migration history",
	description: "The past of one signal of one tool.",
})
export type V2MigrationHistory = typeof V2MigrationHistory.Type

export const V2MigrationItemCount = Schema.Struct({
	tool: Schema.String,
	kind: MigrationItemKind,
	kind_name: Schema.NullOr(Schema.String).annotate({
		description: "What the tool calls items of the kind `other`.",
		examples: ["Contact points"],
	}),
	found: Schema.Number.annotate({ description: "All items of this kind in the tool." }),
	created: Schema.Number,
	cannot_move: Schema.Number,
	stays: Schema.Number,
	skipped: Schema.Number,
	matches: Schema.Number.annotate({ description: "Created, and shows the same numbers as the original." }),
	differs: Schema.Number,
	accepted: Schema.Number,
}).annotate({
	identifier: "MigrationItemCount",
	title: "Migration item count",
	description: "Items of one kind in one tool.",
})
export type V2MigrationItemCount = typeof V2MigrationItemCount.Type

export const V2MigrationItemCheck = Schema.Struct({
	expected: Schema.NullOr(Schema.Number).annotate({
		description: "The old tool's number when one is compared. See `parts` for several.",
	}),
	actual: Schema.NullOr(Schema.Number).annotate({ description: "Maple's number for it." }),
	summary: Schema.NullOr(Schema.String),
	note: Schema.NullOr(Schema.String).annotate({ description: "Why they differ, as the agent put it." }),
	parts: Schema.Array(MigrationCheckPart).annotate({
		description: "Each number compared: one per widget of a dashboard.",
	}),
	from: Timestamp,
	to: Timestamp,
	checked_at: Timestamp,
}).annotate({
	identifier: "MigrationItemCheck",
	title: "Migration item check",
	description: "The last comparison with the original.",
})
export type V2MigrationItemCheck = typeof V2MigrationItemCheck.Type

export const V2MigrationItem = Schema.Struct({
	object: Schema.Literal("migration_item"),
	id: MigrationItemPublicId,
	tool: Schema.String,
	kind: MigrationItemKind,
	kind_name: Schema.NullOr(Schema.String),
	source_id: Schema.String,
	source_url: Schema.NullOr(Schema.String),
	name: Schema.String,
	detail: Schema.NullOr(Schema.String),
	state: MigrationItemState,
	reason: Schema.NullOr(Schema.String),
	maple_url: Schema.NullOr(Schema.String).annotate({ description: "Its page in the Maple dashboard." }),
	check_state: MigrationCheckState,
	check: Schema.NullOr(V2MigrationItemCheck),
}).annotate({
	identifier: "MigrationItem",
	title: "Migration item",
	description: "A dashboard, alert, SLO, monitor or issue and what became of it.",
})
export type V2MigrationItem = typeof V2MigrationItem.Type

export const V2MigrationPullRequest = Schema.Struct({
	object: Schema.Literal("migration_pull_request"),
	url: Schema.String,
	purpose: MigrationPullRequestPurpose,
	state: MigrationPullRequestState,
	title: Schema.NullOr(Schema.String),
	opened_at: Timestamp,
}).annotate({
	identifier: "MigrationPullRequest",
	title: "Migration pull request",
	description: "A pull request the agent opened.",
})
export type V2MigrationPullRequest = typeof V2MigrationPullRequest.Type

export const V2MigrationActivity = Schema.Struct({
	object: Schema.Literal("migration_activity"),
	id: Schema.String,
	at: Timestamp,
	actor: MigrationActor,
	tone: MigrationActivityTone,
	text: Schema.String,
	detail: Schema.NullOr(Schema.String),
}).annotate({
	identifier: "MigrationActivity",
	title: "Migration activity",
	description: "Something that happened.",
})
export type V2MigrationActivity = typeof V2MigrationActivity.Type

export const V2MigrationProblem = Schema.Struct({
	object: Schema.Literal("migration_problem"),
	at: Timestamp,
	step: MigrationStep,
	tool: Schema.NullOr(Schema.String),
	problem: Schema.String,
	helped: Schema.NullOr(Schema.String),
	minutes: Schema.NullOr(Schema.Number),
}).annotate({
	identifier: "MigrationProblem",
	title: "Migration problem",
	description: "What the agent ran into.",
})
export type V2MigrationProblem = typeof V2MigrationProblem.Type

export const V2MigrationSummary = Schema.Struct({
	object: Schema.Literal("migration_summary"),
	id: MigrationPublicId,
	created_at: Timestamp,
	finished_at: Schema.NullOr(Timestamp),
	stopped_at: Schema.NullOr(Timestamp),
	tools: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
	next_step: V2MigrationNextStep,
	usage_usd: Schema.Number.annotate({ description: "What the imported history added at normal rates." }),
	items_created: Schema.Number,
}).annotate({
	identifier: "MigrationSummary",
	title: "Migration summary",
	description: "A migration in the list.",
})
export type V2MigrationSummary = typeof V2MigrationSummary.Type

export const V2Migration = Schema.Struct({
	object: Schema.Literal("migration"),
	id: MigrationPublicId,
	created_at: Timestamp,
	agent_name: Schema.NullOr(Schema.String),
	scope: Schema.NullOr(MigrationScope).annotate({
		description:
			"What moves: `live` data from now on, the `history`, or `both`. `null` until the person told their agent.",
	}),
	connected_at: Schema.NullOr(Timestamp),
	agent_last_seen_at: Schema.NullOr(Timestamp),
	live_at: Schema.NullOr(Timestamp).annotate({
		description: "When the first service's live data arrived.",
	}),
	import_approved_at: Schema.NullOr(Timestamp).annotate({
		description: "When a person started the import. Nothing is imported before.",
	}),
	import_started_at: Schema.NullOr(Timestamp),
	import_finished_at: Schema.NullOr(Timestamp),
	import_state: MigrationImportState,
	import_error: Schema.NullOr(Schema.String),
	needs_card: Schema.Boolean,
	check_started_at: Schema.NullOr(Timestamp),
	check_finished_at: Schema.NullOr(Timestamp),
	finished_at: Schema.NullOr(Timestamp),
	stopped_at: Schema.NullOr(Timestamp),
	next_step: V2MigrationNextStep,
	blocker: Schema.NullOr(
		Schema.Struct({ title: Schema.String, detail: Schema.NullOr(Schema.String), reported_at: Timestamp }),
	).annotate({ description: "What the agent can't get past." }),
	history_selection: MigrationHistorySelection.annotate({ description: "Days to import per signal." }),
	tools: Schema.Array(V2MigrationTool),
	services: Schema.Array(V2MigrationService),
	history: Schema.Array(V2MigrationHistory),
	item_counts: Schema.Array(V2MigrationItemCount),
	alerts_to_turn_on: Schema.Array(
		Schema.Struct({ id: MigrationItemPublicId, name: Schema.String }),
	).annotate({ description: "Alerts that match their original or were accepted, and are still off." }),
	pull_requests: Schema.Array(V2MigrationPullRequest),
	problems: Schema.Array(V2MigrationProblem),
	activity: Schema.Array(V2MigrationActivity).annotate({ description: "The latest 50, newest first." }),
}).annotate({
	identifier: "Migration",
	title: "Migration",
	description: "An organization's move from other tools to Maple.",
})
export type V2Migration = typeof V2Migration.Type

export const V2MigrationLookup = Schema.Struct({
	object: Schema.Literal("migration_lookup"),
	migration: Schema.NullOr(V2Migration).annotate({
		description: "The open migration, else the latest one, or `null` before the first.",
	}),
}).annotate({
	identifier: "MigrationLookup",
	title: "Migration lookup",
	description: "The current migration, if any.",
})
export type V2MigrationLookup = typeof V2MigrationLookup.Type

export const V2MigrationPrompt = Schema.Struct({
	object: Schema.Literal("migration_prompt"),
	code: Schema.String.annotate({
		description:
			"Connects one coding agent as you, once, within an hour. Returned only here; treat it like a password.",
	}),
	expires_at: Timestamp,
	migration: V2Migration,
}).annotate({
	identifier: "MigrationPrompt",
	title: "Migration prompt",
	description: "A code that connects a coding agent.",
})
export type V2MigrationPrompt = typeof V2MigrationPrompt.Type

export const V2MigrationUpdateParams = Schema.Struct({
	history_selection: Schema.optionalKey(
		Schema.Struct({
			logs: Schema.optionalKey(MigrationHistoryDays),
			traces: Schema.optionalKey(MigrationHistoryDays),
			metrics: Schema.optionalKey(MigrationHistoryDays),
			events: Schema.optionalKey(MigrationHistoryDays),
		}),
	).annotate({
		description:
			"Days to import per signal, until a person starts the import. While it waits for a card they can still be lowered.",
	}),
	continue_to_history: Schema.optionalKey(Schema.Literal(true)).annotate({
		description: "Go on to the history although some services send nothing yet.",
	}),
	import: Schema.optionalKey(Schema.Literals(["start", "resume"])).annotate({
		description:
			"`start` imports the selected history, which is billed as live data. `resume` goes on after a stop.",
	}),
	pull_request_merged: Schema.optionalKey(Schema.String).annotate({
		description: "The URL of an open pull request a person says is merged.",
	}),
	skip_tool: Schema.optionalKey(Schema.String).annotate({ description: "Go on without this tool." }),
	skip_service: Schema.optionalKey(Schema.String).annotate({ description: "Go on without this service." }),
	accept_items: Schema.optionalKey(
		Schema.Array(Schema.Struct({ id: MigrationItemPublicId, checked_at: Schema.String })),
	).annotate({
		description:
			"The differences of these items are fine. `checked_at` names the comparison that was looked at: when one was compared again since, all are refused.",
	}),
	turns_on_accepted: Schema.optionalKey(Schema.Literal(true)).annotate({
		description:
			"The alerts in `accept_items` are turned on next, with `POST /v2/migrations/{id}/alerts/enable`. Without it they stay off, and nobody is asked about them again.",
	}),
	finish_review: Schema.optionalKey(Schema.Literal(true)).annotate({
		description: "Nothing the check left is worth another look.",
	}),
	end: Schema.optionalKey(Schema.Literals(["finish", "stop"])).annotate({
		description: "`finish` closes a completed migration, `stop` ends it early. What is in Maple stays.",
	}),
}).annotate({ identifier: "MigrationUpdateParams", title: "Migration update parameters" })
export type V2MigrationUpdateParams = typeof V2MigrationUpdateParams.Type

export const V2MigrationAlertsEnableParams = Schema.Struct({
	item_ids: Schema.optionalKey(Schema.Array(MigrationItemPublicId)).annotate({
		description:
			"Only these alerts; the others stay off and are not asked about again. An empty list leaves all of them off. Leave it out to turn on all of `alerts_to_turn_on`.",
	}),
}).annotate({ identifier: "MigrationAlertsEnableParams", title: "Migration alerts to turn on" })

export const V2MigrationDay = Schema.Struct({
	object: Schema.Literal("migration_day"),
	tool: Schema.String,
	signal: MigrationFileSignal,
	day: Schema.String.annotate({ description: "UTC day.", examples: ["2026-12-12"] }),
	uploaded: Schema.Boolean.annotate({ description: "Whether the agent has sent all of it." }),
	source_records: Schema.NullOr(Schema.Number).annotate({ description: "What the old tool counts." }),
	uploaded_records: Schema.Number,
	imported_records: Schema.Number,
	cut_records: Schema.Number,
	refused_records: Schema.Number,
	maple_records: Schema.NullOr(Schema.Number).annotate({ description: "What Maple counts, once checked." }),
	error: Schema.NullOr(Schema.String),
}).annotate({
	identifier: "MigrationDay",
	title: "Migration day",
	description: "One day of one signal, in both tools.",
})
export type V2MigrationDay = typeof V2MigrationDay.Type

const idParams = { id: MigrationPublicId }
const common = publicErrors(MigrationsDisabledError, MigrationUnavailableError)
const onOne = publicErrors(MigrationsDisabledError, MigrationNotFoundError, MigrationUnavailableError)

const doc = (identifier: string, summary: string, description: string) =>
	OpenApi.annotations({ identifier, summary, description })

export class V2MigrationsApiGroup extends HttpApiGroup.make("migrations")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: ListQuery,
			success: ListOf(V2MigrationSummary),
			error: [V2ParameterInvalid.schema, ...common],
		}).annotateMerge(
			doc("listMigrations", "List migrations", "Newest first. Requires the `migrations:read` scope."),
		),
	)
	.add(
		HttpApiEndpoint.get("current", "/current", {
			success: V2MigrationLookup,
			error: common,
		}).annotateMerge(
			doc(
				"getCurrentMigration",
				"Look up the current migration",
				"The open migration, else the latest one, or `migration: null` before the first. Poll this to follow it. Requires the `migrations:read` scope.",
			),
		),
	)
	.add(
		HttpApiEndpoint.post("start", "/", {
			success: V2MigrationPrompt,
			error: [
				V2InsufficientPermissions.schema,
				...publicErrors(
					MigrationsDisabledError,
					MigrationRateLimitedError,
					MigrationUnavailableError,
				),
			],
		})
			.annotate(EndpointAccess, requires("integrations:manage"))
			.annotateMerge(
				doc(
					"startMigration",
					"Start a migration or add an agent to it",
					"Starts a migration, or continues the open one, and returns a single-use code that connects a coding agent as you within the next hour. Takes a signed-in session: an API key is refused.",
				),
			),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: idParams,
			success: V2Migration,
			error: onOne,
		}).annotateMerge(
			doc("getMigration", "Retrieve a migration", "Requires the `migrations:read` scope."),
		),
	)
	.add(
		HttpApiEndpoint.patch("update", "/:id", {
			params: idParams,
			payload: V2MigrationUpdateParams,
			success: V2Migration,
			error: [
				V2InsufficientPermissions.schema,
				...publicErrors(
					MigrationsDisabledError,
					MigrationNotFoundError,
					MigrationConflictError,
					MigrationInvalidError,
					MigrationUnavailableError,
				),
			],
		})
			.annotate(EndpointAccess, requires("integrations:manage"))
			.annotateMerge(
				doc(
					"updateMigration",
					"Update a migration",
					"Changes the history to import, starts or resumes the import, goes on without a tool or service, accepts differences, says that a pull request is merged, or ends the migration. Ending it revokes the keys its agents got. Takes a signed-in session: an API key is refused.",
				),
			),
	)
	.add(
		HttpApiEndpoint.post("enableAlerts", "/:id/alerts/enable", {
			params: idParams,
			payload: V2MigrationAlertsEnableParams,
			success: V2Migration,
			error: [
				V2InsufficientPermissions.schema,
				V2ParameterInvalid.schema,
				...publicErrors(
					MigrationsDisabledError,
					MigrationNotFoundError,
					MigrationInvalidError,
					MigrationUnavailableError,
					AlertForbiddenError,
					AlertValidationError,
					AlertPersistenceError,
					AlertRuleNotFoundError,
					AlertRuleDestinationNotFoundError,
					AlertRuleStoredConfigInvalidError,
				),
			],
		})
			.annotate(EndpointAccess, handlerChecks("alerts:manage", "query:sql"))
			.annotateMerge(
				doc(
					"enableMigrationAlerts",
					"Turn on a migration's alerts",
					"Turns on the alerts that match their original or were accepted, as updating each alert rule would. Alerts that are already on stay on. Takes a signed-in session: an API key is refused. Requires an org-admin or engineer role.",
				),
			),
	)
	.add(
		HttpApiEndpoint.get("listItems", "/:id/items", {
			params: idParams,
			query: Schema.Struct({
				...ListQuery.fields,
				tool: Schema.optional(Schema.String),
				kind: Schema.optional(MigrationItemKind),
				kind_name: Schema.optional(Schema.String),
				state: Schema.optional(MigrationItemState),
				check_state: Schema.optional(MigrationCheckState),
			}),
			success: ListOf(V2MigrationItem),
			error: [V2ParameterInvalid.schema, ...onOne],
		}).annotateMerge(
			doc(
				"listMigrationItems",
				"List a migration's items",
				"Dashboards, alerts, SLOs, monitors and issues with what became of them, by name. Requires the `migrations:read` scope.",
			),
		),
	)
	.add(
		HttpApiEndpoint.get("listDays", "/:id/days", {
			params: idParams,
			query: Schema.Struct({
				tool: Schema.optional(Schema.String),
				signal: Schema.optional(MigrationFileSignal),
			}),
			success: ListOf(V2MigrationDay),
			error: [V2ParameterInvalid.schema, ...onOne],
		}).annotateMerge(
			doc(
				"listMigrationDays",
				"List a migration's days",
				"Each imported day with the old tool's count and Maple's, newest first, always all of them. Requires the `migrations:read` scope.",
			),
		),
	)
	.prefix("/v2/migrations")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Migrations",
			description:
				"Moving from other observability tools to Maple: a coding agent does the work, Maple imports the history and checks that both agree.",
		}),
	) {}
