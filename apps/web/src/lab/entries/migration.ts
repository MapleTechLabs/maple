import * as Policy from "@maple/domain/policy"
import { MIGRATION_NEXT_STEP_CODES } from "@maple/domain/migration/next-step"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { V2Migration } from "@maple/domain/http/v2"
import { Effect, Option, Record as Rec } from "effect"
import { defineNativePage } from "../../island"
import { migrationPageSpec } from "../../pages/migration"
import type { MigrationModel } from "../../pages/migration/def"
import { sidebarBadge } from "../../pages/migration/derive"
import {
	ALL_THE_SAME,
	ALL_THE_SAME_DAYS,
	ALL_THE_SAME_ITEMS,
	CARD_IN_IMPORT,
	LONG_NAMES,
	MIGRATION_AT,
	MIGRATION_ID,
	MIGRATION_NOW,
	SHARED_SIGNALS,
	TWO_KEYS,
	TWO_PULL_REQUESTS,
} from "../../pages/migration/fixture-migration"
import { type MigrationAnswers, migrationFixturePage } from "../../pages/migration/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/migration?item=<next step or state>`: the migration page inside the real shell, over fixture
// reads for each next step the API can answer and for the states around them.

const ITEMS = [
	...MIGRATION_NEXT_STEP_CODES,
	"loading",
	"failed",
	"read-only",
	"clipboard-refused",
	"long-names",
	"tool-open",
	"tool-dashboards",
	"difference-dashboards",
	"difference-alerts",
	"cannot-move",
	"items-failed",
	"stop-dialog",
	"skip-dialog",
	"two-pull-requests",
	"two-keys",
	"shared-signals",
	"card-in-import",
	"history-only",
	"long-quiet",
	"one-alert",
	"results-dashboards",
	"results-history",
	"results-alerts",
	"results-failed",
	"past-connect",
	"past-find",
	"past-live",
	"past-history",
	"past-check",
] as const
type Item = (typeof ITEMS)[number]

const DOWN = Effect.fail(toLoadFailure(new Error("The API is down")))

const answersOf = (item: Item): MigrationAnswers => {
	switch (item) {
		case "copy_prompt":
			return { migration: Effect.succeed(null) }
		case "loading":
			return { migration: null }
		case "failed":
			return { migration: DOWN }
		case "read-only":
			return {
				migration: Effect.succeed(MIGRATION_AT.choose_history),
				grants: Policy.grantsOf(["org:analyst"]),
			}
		case "clipboard-refused":
			return { migration: Effect.succeed(MIGRATION_AT.waiting_for_agent) }
		case "long-names":
			return { migration: Effect.succeed(LONG_NAMES) }
		case "tool-open":
		case "tool-dashboards":
			return { migration: Effect.succeed(MIGRATION_AT.writing_adapter) }
		case "difference-dashboards":
		case "difference-alerts":
		case "cannot-move":
			return { migration: Effect.succeed(MIGRATION_AT.review_check) }
		case "items-failed":
			return { migration: Effect.succeed(MIGRATION_AT.review_check), items: DOWN }
		case "stop-dialog":
			return { migration: Effect.succeed(MIGRATION_AT.importing) }
		case "skip-dialog":
			return { migration: Effect.succeed(MIGRATION_AT.needs_access) }
		case "two-pull-requests":
			return { migration: Effect.succeed(TWO_PULL_REQUESTS) }
		case "two-keys":
			return { migration: Effect.succeed(TWO_KEYS) }
		case "shared-signals":
			return { migration: Effect.succeed(SHARED_SIGNALS) }
		case "card-in-import":
			return { migration: Effect.succeed(CARD_IN_IMPORT) }
		case "history-only":
			return { migration: Effect.succeed({ ...MIGRATION_AT.choose_history, scope: "history" }) }
		case "long-quiet":
			return {
				migration: Effect.succeed({
					...MIGRATION_AT.agent_quiet,
					agent_last_seen_at: "2026-12-18T09:00:00.000Z",
				}),
			}
		case "one-alert":
		case "results-dashboards":
			return {
				migration: Effect.succeed(ALL_THE_SAME),
				items: Effect.succeed(ALL_THE_SAME_ITEMS),
				days: Effect.succeed(ALL_THE_SAME_DAYS),
			}
		case "results-history":
		case "results-alerts":
			return { migration: Effect.succeed(MIGRATION_AT.review_check) }
		case "results-failed":
			return { migration: Effect.succeed(MIGRATION_AT.checking), items: DOWN, days: DOWN }
		case "past-connect":
		case "past-find":
		case "past-live":
		case "past-history":
			return { migration: Effect.succeed(MIGRATION_AT.review_check) }
		case "past-check":
			return { migration: Effect.succeed(MIGRATION_AT.finished) }
		default:
			return { migration: Effect.succeed(MIGRATION_AT[item]) }
	}
}

const seedOf = (item: Item): Partial<MigrationModel> => {
	switch (item) {
		case "clipboard-refused":
			return {
				copied: { source: "now", status: "error" },
				promptFor: { migrationId: MIGRATION_ID, code: "waiting_for_agent" },
				prompt: "Migrate this project to Maple.\nMigration code: maple_mg_lab",
			}
		case "tool-open":
			return { openTool: { tool: "sentry", tab: null, isAll: false, cursors: [] } }
		case "tool-dashboards":
			return { openTool: { tool: "datadog", tab: "dashboard/", isAll: false, cursors: [] } }
		case "difference-dashboards":
			return {
				sheet: {
					_tag: "Difference",
					migrationId: MIGRATION_ID,
					difference: {
						kind: "dashboard",
						note: "The p99 is lower: Datadog rounds it to the next bucket.",
					},
				},
			}
		case "difference-alerts":
			return {
				sheet: {
					_tag: "Difference",
					migrationId: MIGRATION_ID,
					difference: { kind: "alert", note: "Maple also counts requests that timed out." },
				},
			}
		case "cannot-move":
			return { sheet: { _tag: "CannotMove", migrationId: MIGRATION_ID, cursors: [] } }
		case "stop-dialog":
			return { confirm: { migrationId: MIGRATION_ID, question: { _tag: "Stop" } } }
		case "skip-dialog":
			return {
				confirm: {
					migrationId: MIGRATION_ID,
					question: { _tag: "SkipTool", tool: "datadog", name: "Datadog" },
				},
			}
		case "results-dashboards":
		case "results-failed":
			return { openResult: { row: "dashboard", isAll: false, cursors: [] } }
		case "results-history":
			return { openResult: { row: "history", isAll: false, cursors: [] } }
		case "results-alerts":
			return { openResult: { row: "alert", isAll: false, cursors: [] } }
		case "past-connect":
			return { openStep: { migrationId: MIGRATION_ID, step: "connect" } }
		case "past-find":
			return { openStep: { migrationId: MIGRATION_ID, step: "find" } }
		case "past-live":
			return { openStep: { migrationId: MIGRATION_ID, step: "live" } }
		case "past-history":
			return { openStep: { migrationId: MIGRATION_ID, step: "history" } }
		case "past-check":
			return { openStep: { migrationId: MIGRATION_ID, step: "check" } }
		default:
			return {}
	}
}

export const lab = nativeShellLab("Migration", {
	path: "/lab/migration",
	items: ITEMS,
	route: AppRoute.Migration({ search: {} }),
	orgId: "org_lab_migration",
	migrationStatus: (item) =>
		Option.match(Rec.get<string, V2Migration>(MIGRATION_AT, item), {
			onNone: () => null,
			onSome: (migration) => sidebarBadge(migration, MIGRATION_NOW),
		}),
	page: (item) =>
		defineNativePage("Migration", migrationFixturePage(answersOf(item), seedOf(item)), {
			...migrationPageSpec,
			props: (route, envelope) => ({
				search: route.search,
				...envelope,
				// Hosted: the grants come from the session, and retention is a setting.
				context: {
					...envelope.context,
					requiresSession:
						item === "read-only" || item === "shared-signals" || envelope.context.requiresSession,
				},
			}),
		}),
})
