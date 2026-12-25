import * as Policy from "@maple/domain/policy"
import { MIGRATION_NEXT_STEP_CODES } from "@maple/domain/migration/next-step"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { V2Migration } from "@maple/domain/http/v2"
import { Effect, Option, Record as Rec } from "effect"
import { defineNativePage } from "../../island"
import { migrationPageSpec } from "../../pages/migration"
import { EVERY_ITEM } from "../../pages/migration/view-parts"
import type { MigrationModel } from "../../pages/migration/def"
import { sidebarBadge } from "../../pages/migration/derive"
import {
	CARD_IN_IMPORT,
	LEFT_OVER,
	LONG_NAMES,
	MIGRATION_AT,
	MIGRATION_ID,
	MIGRATION_NOW,
	SECOND_TRY,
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
	"plan-needs-card",
	"clipboard-refused",
	"all-services",
	"long-names",
	"items",
	"items-loading",
	"items-failed",
	"items-empty",
	"item-differs",
	"item-dashboard",
	"item-matches",
	"item-cannot-move",
	"alerts",
	"days",
	"stop-dialog",
	"skip-dialog",
	"two-pull-requests",
	"two-keys",
	"second-try",
	"shared-signals",
	"card-in-import",
	"left-over",
	"old-activity",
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
				migration: Effect.succeed(MIGRATION_AT.import_paused),
				grants: Policy.grantsOf(["org:analyst"]),
			}
		case "plan-needs-card":
			return { migration: Effect.succeed({ ...MIGRATION_AT.merge_pull_request, needs_card: true }) }
		case "clipboard-refused":
			return { migration: Effect.succeed(MIGRATION_AT.waiting_for_agent) }
		case "all-services":
			return { migration: Effect.succeed(MIGRATION_AT.importing) }
		case "long-names":
			return { migration: Effect.succeed(LONG_NAMES) }
		case "items":
		case "item-differs":
		case "item-dashboard":
		case "item-matches":
		case "item-cannot-move":
		case "alerts":
			return { migration: Effect.succeed(MIGRATION_AT.turn_on_alerts) }
		case "items-loading":
			return { migration: Effect.succeed(MIGRATION_AT.turn_on_alerts), items: null }
		case "items-failed":
			return { migration: Effect.succeed(MIGRATION_AT.turn_on_alerts), items: DOWN }
		case "items-empty":
			return { migration: Effect.succeed(MIGRATION_AT.turn_on_alerts), items: Effect.succeed([]) }
		case "days":
		case "stop-dialog":
			return { migration: Effect.succeed(MIGRATION_AT.importing) }
		case "skip-dialog":
			return { migration: Effect.succeed(MIGRATION_AT.needs_access) }
		case "two-pull-requests":
			return { migration: Effect.succeed(TWO_PULL_REQUESTS) }
		case "two-keys":
			return { migration: Effect.succeed(TWO_KEYS) }
		case "second-try":
			return { migration: Effect.succeed(SECOND_TRY) }
		case "shared-signals":
			return { migration: Effect.succeed(SHARED_SIGNALS) }
		case "card-in-import":
			return { migration: Effect.succeed(CARD_IN_IMPORT) }
		case "left-over":
			return { migration: Effect.succeed(LEFT_OVER) }
		case "old-activity":
			return {
				migration: Effect.succeed({
					...MIGRATION_AT.agent_quiet,
					agent_last_seen_at: "2026-12-18T09:00:00.000Z",
				}),
			}
		default:
			return { migration: Effect.succeed(MIGRATION_AT[item]) }
	}
}

const itemsSheet = (openItem: string | null): Partial<MigrationModel> => ({
	sheet: { _tag: "Items", migrationId: MIGRATION_ID, filter: EVERY_ITEM, cursors: [], openItem },
})

const seedOf = (item: Item): Partial<MigrationModel> => {
	switch (item) {
		case "clipboard-refused":
			return {
				copied: { source: "now", status: "error" },
				promptFor: { migrationId: MIGRATION_ID, code: "waiting_for_agent" },
				prompt: "Migrate this project to Maple.\nMigration code: maple_mg_lab",
			}
		case "all-services":
			return { areServicesOpen: true }
		case "items":
		case "items-loading":
		case "items-failed":
		case "items-empty":
			return itemsSheet(null)
		case "item-differs":
			return itemsSheet("alert-error-rate")
		case "item-dashboard":
			return itemsSheet("dash-latency")
		case "item-matches":
			return itemsSheet("slo-checkout")
		case "alerts":
			return {
				sheet: {
					_tag: "Alerts",
					migrationId: MIGRATION_ID,
					off: ["alert-ready-1", "alert-ready-4"],
				},
			}
		case "item-cannot-move":
			return itemsSheet("dash-host-map")
		case "days":
			return { sheet: { _tag: "Days", migrationId: MIGRATION_ID, tool: "datadog", signal: "logs" } }
		case "stop-dialog":
			return { confirm: { migrationId: MIGRATION_ID, question: { _tag: "Stop" } } }
		case "skip-dialog":
			return {
				confirm: {
					migrationId: MIGRATION_ID,
					question: { _tag: "SkipTool", tool: "datadog", name: "Datadog" },
				},
			}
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
