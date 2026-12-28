// What the coding agent reports about a migration. The MCP tools publish these schemas as their
// parameters, so the descriptions are written for the agent.

import { Schema } from "effect"
import {
	MIGRATION_KIND_NAME_MAX,
	MIGRATION_NAME_MAX,
	MIGRATION_NOTE_MAX,
	MIGRATION_PROBLEM_MAX,
	MIGRATION_URL_MAX,
	MigrationAdapterKind,
	MigrationFileSignal,
	MigrationItemKind,
	MigrationItemState,
	MigrationPullRequestPurpose,
	MigrationPullRequestState,
	MigrationStep,
	MigrationToolSlug,
	MigrationToolState,
} from "./model"
import { pullRequestAddressOf, webAddressOf } from "./web-address"

const text = (max: number, description: string) =>
	Schema.String.check(Schema.isMaxLength(max)).annotate({ description })
const requiredText = (max: number, description: string) =>
	Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(max)).annotate({
		description,
	})
/** Agents leave a field out or send null for "nothing": both mean the same. */
const optional = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema))

const address = (parse: (value: string) => string | null, expected: string) => (description: string) =>
	Schema.String.check(
		Schema.makeFilter((value: string) => parse(value) !== null, { title: "webAddress", expected }),
		// Last, so the description ends up on a check that JSON Schema can show.
		Schema.isMaxLength(MIGRATION_URL_MAX),
	).annotate({ description })
const url = address(webAddressOf, "a full address starting with https://, without spaces or a login in it")
const pullRequestUrl = address(
	pullRequestAddressOf,
	"the pull request's plain address, without anything after a ? or #",
)

const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const MigrationToolReport = Schema.Struct({
	tool: MigrationToolSlug,
	name: requiredText(MIGRATION_NAME_MAX, "The tool's name as people write it: Sentry, Grafana Loki."),
	state: MigrationToolState.annotate({
		description:
			"found: it is used in this code. needs_access: a person has to give you a key or login first. reading: you are looking at what it holds. read: you have counted its data and listed its dashboards, alerts, SLOs and monitors. skipped: it stays out of the migration.",
	}),
	adapter: optional(
		MigrationAdapterKind.annotate({
			description:
				"ready: you use an adapter Maple ships. written: you write one. Leave out for the default.",
		}),
	),
	signals: optional(
		Schema.Array(
			Schema.Struct({
				signal: MigrationFileSignal,
				days: optional(Count.annotate({ description: "Days of history the tool still holds." })),
				records: optional(Count.annotate({ description: "Records in those days." })),
				bytes: optional(Count.annotate({ description: "Their size as JSON, estimated." })),
				unavailable: optional(
					text(MIGRATION_NOTE_MAX, "Why this signal can't be exported. Leave out when it can."),
				),
			}),
		).annotate({
			description:
				"What the tool holds per signal. Needed before its history can be imported. Send every signal each time: they replace the ones sent before.",
		}),
	),
	note: optional(
		text(
			MIGRATION_NOTE_MAX,
			"One short line for the person. With needs_access: exactly which key or role you need.",
		),
	),
	access_url: optional(url("The page in the tool where the person creates that access.")),
})
export type MigrationToolReport = typeof MigrationToolReport.Type

export const MigrationServiceReport = Schema.Struct({
	service: Schema.String.check(
		Schema.isPattern(/^[^\p{Cc}\p{Cf}]+$/u),
		Schema.isMaxLength(MIGRATION_NAME_MAX),
	).annotate({ description: "The service.name it sends to Maple under." }),
	runtime: optional(text(MIGRATION_NAME_MAX, "What it runs on: Node.js, Next.js, Go.")),
	setup_path: optional(text(MIGRATION_NOTE_MAX, "The file in the repository that starts its telemetry.")),
	repository: optional(
		text(
			MIGRATION_NAME_MAX,
			"The repository its code is in: acme/shop. The person sees it next to the service.",
		),
	),
	tools: Schema.Array(MigrationToolSlug).annotate({
		description: "The tools it sends to today, by short name.",
	}),
})
export type MigrationServiceReport = typeof MigrationServiceReport.Type

export const MigrationItemReport = Schema.Struct({
	tool: MigrationToolSlug,
	kind: MigrationItemKind.annotate({
		description:
			"other: anything the tool holds that is none of these, such as contact points or saved searches. Name it with kind_name.",
	}),
	kind_name: optional(
		text(
			MIGRATION_KIND_NAME_MAX,
			'With kind other: what the tool calls them, in the plural and always the same: "Contact points".',
		),
	),
	source_id: requiredText(MIGRATION_NAME_MAX, "The item's id in the tool. Reporting it again updates it."),
	source_url: optional(url("The item's page in the tool.")),
	name: requiredText(MIGRATION_NAME_MAX, "The item's name in the tool."),
	detail: optional(
		text(MIGRATION_NAME_MAX, "One short line that tells it apart: 12 panels, folder Payments."),
	),
	state: MigrationItemState.annotate({
		description:
			"found: it exists in the tool. created: you made its equal in Maple, or built it into another object; a dashboard, alert, SLO or monitor needs maple_id. cannot_move: Maple has no equal; needs a reason. stays: it belongs to a product Maple does not have, so it stays in the tool; needs a reason. skipped: left out on purpose.",
	}),
	reason: optional(text(MIGRATION_NOTE_MAX, "Why it can't move or stays, for the person to read.")),
	maple_id: optional(
		text(
			MIGRATION_NAME_MAX,
			"The id of the dashboard, alert rule, SLO or uptime monitor you created in Maple. Not needed for issue and other.",
		),
	),
})
export type MigrationItemReport = typeof MigrationItemReport.Type

export const MigrationPullRequestReport = Schema.Struct({
	url: pullRequestUrl("The pull request's address."),
	purpose: MigrationPullRequestPurpose.annotate({
		description:
			"send: the services also send to Maple, next to the old tools. remove: the old tools leave the code.",
	}),
	state: MigrationPullRequestState.annotate({
		description: "Report open when you open it, and merged or closed as soon as you see it.",
	}),
	title: optional(text(MIGRATION_NAME_MAX, "The pull request's title.")),
})
export type MigrationPullRequestReport = typeof MigrationPullRequestReport.Type

export const MigrationProblemReport = Schema.Struct({
	step: MigrationStep.annotate({ description: "The step it happened in, as get_migration names it." }),
	tool: optional(MigrationToolSlug),
	problem: requiredText(
		MIGRATION_PROBLEM_MAX,
		"What went wrong, in plain words. The person reads it. Never keys, file contents or customer data.",
	),
	helped: optional(text(MIGRATION_PROBLEM_MAX, "What solved it, if anything did.")),
	minutes: optional(Count.annotate({ description: "Roughly how many minutes it cost." })),
	blocking: optional(
		Schema.Boolean.annotate({
			description: "true when you can't go on without help: the person is then asked to act.",
		}),
	),
	title: optional(text(MIGRATION_NAME_MAX, "With blocking: one short line that says what is stuck.")),
})
export type MigrationProblemReport = typeof MigrationProblemReport.Type

export const MigrationExpectedValue = Schema.Struct({
	name: requiredText(
		MIGRATION_NAME_MAX,
		"dashboard: the title or id of the widget in Maple. alert: fired or last_value. slo: attainment. monitor: interval_seconds.",
	),
	value: Schema.NullOr(Schema.Finite).annotate({
		description:
			"The number the old tool shows for it, in the unit the Maple object uses. null when the old tool shows no data, or when there is no number to give.",
	}),
})
export type MigrationExpectedValue = typeof MigrationExpectedValue.Type

export const MigrationComparisonNote = optional(
	text(
		MIGRATION_NOTE_MAX,
		"Why the numbers differ, in one line for the person. Use the very same words for every item with the same cause: the person then decides about them at once.",
	),
)
export const MigrationCheckSummary = optional(
	text(MIGRATION_NOTE_MAX, "One line for the person on what still differs and why."),
)
