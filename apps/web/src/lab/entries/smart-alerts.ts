import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, DateTime, Effect, Number as Num, Option } from "effect"
import { defineNativePage } from "../../island"
import { incidentRow } from "../../kit/alert-test-rows"
import { orgOf } from "../../kit/org-switcher-fixtures"
import { smartAlertsPageSpec } from "../../pages/alerts/smart"
import {
	type SmartAlertsAnswers,
	type SmartAlertsSeed,
	smartAlertsIslandFixturePage,
} from "../../pages/alerts/smart/fixtures"
import type { ShellClerk } from "../../root/shell/state"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"
import {
	pagesOf,
	SHADOW_WAITING,
	SHADOW_WARMING_UP,
	shadowScoring,
	shadowStalled,
	SMART_ALERTS_DESTINATIONS,
	SMART_ALERTS_NO_SETTINGS,
	SMART_ALERTS_NOW,
	SMART_ALERTS_OLDER_ROWS,
	SMART_ALERTS_SETTINGS,
	smartAlertsDraft,
	smartAlertsRows,
	unsentRows,
} from "../smart-alerts-fixture"

// `/lab/smart-alerts?item=<state>&data=worst`: the Smart Alerts page (Effect UI) inside the real
// shell, over fixture reads for each state of its destinations and of the worker.

const ITEMS = [
	"populated",
	"no-destinations",
	"add-destination-dialog",
	"none-chosen",
	"unsaved",
	"saving",
	"save-failed",
	"read-only",
	"loading",
	"sync-unavailable",
	"ai-card-gate",
	"waiting",
	"warming-up",
	"quiet",
	"filtered",
	"filtered-empty",
	"stalled",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const ORG_ID = "org_lab_smart_alerts"

/** An org in the pilot whose viewer reads telemetry, so the sidebar shows the Smart Alerts row. */
const PILOT_CLERK: ShellClerk = {
	maybeUserId: Option.none(),
	maybeUser: Option.none(),
	maybeOrganization: Option.some({
		...orgOf(ORG_ID, "Acme Inc"),
		flags: orgOf(ORG_ID, "Acme Inc").flags,
	}),
	memberships: [],
	customer: undefined,
	customerReadAtMs: 0,
	// The sidebar row needs `telemetry:read` beside the pilot flag.
	maybeGrants: Option.some(Policy.allPermissions),
}

/** Pages to PagerDuty and a channel, warnings to a channel and a disabled webhook. */
const CHOSEN = {
	settings: Effect.succeed(SMART_ALERTS_SETTINGS),
	destinations: SMART_ALERTS_DESTINATIONS,
}

/** Destinations exist and none is chosen. */
const UNSET = {
	settings: Effect.succeed(SMART_ALERTS_NO_SETTINGS),
	destinations: SMART_ALERTS_DESTINATIONS,
}

/** The stored lists with the email destination added to Warnings and the webhook removed. */
const EDITS = smartAlertsDraft(
	["PagerDuty Platform on-call", "#incidents"],
	["#platform-alerts", "platform-oncall"],
)

const answersOf = (item: Item, data: LabData): SmartAlertsAnswers => {
	const rows = smartAlertsRows(data === "worst")
	const all = [...rows, ...SMART_ALERTS_OLDER_ROWS]
	const paged = pagesOf(rows, SMART_ALERTS_OLDER_ROWS)
	const none = pagesOf([])
	// With no destination set, all decisions are unsent.
	const recorded = {
		status: Effect.succeed(shadowScoring(all)),
		page: (...args: Parameters<typeof paged>) =>
			Effect.succeed(pagesOf(unsentRows(rows), unsentRows(SMART_ALERTS_OLDER_ROWS))(...args)),
	}
	const scoring = {
		status: Effect.succeed(shadowScoring(all)),
		page: (...args: Parameters<typeof paged>) => Effect.succeed(paged(...args)),
		incidents: [
			incidentRow({
				id: "0199a003-0000-7000-8000-000000000091",
				rule_name: "Maple AI: checkout-api",
				signal_type: "smart_alert",
				severity: "critical",
				status: "open",
				group_key: "checkout-api",
				labels_json: {
					service: "checkout-api",
					env: "production",
					reason: "severe_errors, http_5xx",
				},
				first_triggered_at: DateTime.formatIso(
					DateTime.makeUnsafe(Num.subtract(SMART_ALERTS_NOW, Num.multiply(6, 60_000))),
				),
				last_triggered_at: DateTime.formatIso(
					DateTime.makeUnsafe(Num.subtract(SMART_ALERTS_NOW, Num.multiply(3, 60_000))),
				),
			}),
			incidentRow({
				id: "0199a003-0000-7000-8000-000000000092",
				rule_name: "Maple AI: payments-worker",
				signal_type: "smart_alert",
				severity: "warning",
				status: "open",
				group_key: "payments-worker",
				labels_json: { service: "payments-worker", env: "production", reason: "latency" },
				first_triggered_at: DateTime.formatIso(
					DateTime.makeUnsafe(Num.subtract(SMART_ALERTS_NOW, Num.multiply(21, 60_000))),
				),
				last_triggered_at: DateTime.formatIso(
					DateTime.makeUnsafe(Num.subtract(SMART_ALERTS_NOW, Num.multiply(21, 60_000))),
				),
			}),
		],
	}
	switch (item) {
		case "no-destinations":
		case "add-destination-dialog":
			return { ...recorded, settings: Effect.succeed(SMART_ALERTS_NO_SETTINGS), destinations: [] }
		case "none-chosen":
			return { ...recorded, ...UNSET }
		case "saving":
			// The save never answers, so the button keeps its spinner.
			return { ...scoring, ...CHOSEN, save: null }
		case "save-failed":
			return {
				...scoring,
				...CHOSEN,
				save: Effect.fail(toLoadFailure(new Error("The API is down"))),
			}
		case "read-only":
			return { ...scoring, ...CHOSEN, grants: Policy.grantsOf(["org:analyst"]) }
		case "loading":
			return { status: null, page: () => null, settings: null, destinations: null }
		case "sync-unavailable":
			return { ...scoring, ...CHOSEN, destinations: "unavailable" }
		case "waiting":
			return {
				...UNSET,
				status: Effect.succeed(SHADOW_WAITING),
				page: (...args) => Effect.succeed(none(...args)),
			}
		case "warming-up":
			return {
				...UNSET,
				status: Effect.succeed(SHADOW_WARMING_UP),
				page: (...args) => Effect.succeed(none(...args)),
			}
		case "quiet":
			return {
				...CHOSEN,
				status: Effect.succeed(shadowScoring([])),
				page: (...args) => Effect.succeed(none(...args)),
			}
		case "filtered-empty": {
			// The same org with no update stored: the Updates filter has nothing to list.
			const kept = Arr.filter(all, (row) => row.decision !== "update")
			return {
				...CHOSEN,
				status: Effect.succeed(shadowScoring(kept)),
				page: (...args) => Effect.succeed(pagesOf(kept)(...args)),
			}
		}
		case "stalled":
			return {
				...CHOSEN,
				status: Effect.succeed(shadowStalled(all)),
				page: (...args) => Effect.succeed(paged(...args)),
			}
		case "failed":
			return {
				status: Effect.fail(toLoadFailure(new Error("The API is down"))),
				page: () => Effect.fail(toLoadFailure(new Error("The API is down"))),
				settings: Effect.fail(toLoadFailure(new Error("The API is down"))),
				destinations: null,
			}
		default:
			return { ...scoring, ...CHOSEN }
	}
}

/** The form as each editing state enters it: edited, mid-save, or after a save the API refused. */
const seedOf = (item: Item): SmartAlertsSeed => {
	switch (item) {
		case "add-destination-dialog":
			return { destinationDialog: { target: null, opening: 1 }, dialogOpenings: 1 }
		case "unsaved":
			return { edits: EDITS }
		case "saving":
			return { edits: EDITS, isSaving: true }
		case "save-failed":
			return { edits: EDITS, saveError: "The API is down" }
		default:
			return {}
	}
}

const routeOf = (item: Item): AppRoute =>
	AppRoute.SmartAlerts({
		search:
			item === "filtered"
				? { decision: "warn" }
				: item === "filtered-empty"
					? { decision: "update" }
					: {},
	})

export const lab = nativeShellLab("Smart Alerts", {
	path: "/lab/smart-alerts",
	items: ITEMS,
	route: routeOf,
	orgId: ORG_ID,
	clerk: PILOT_CLERK,
	page: (item, data) =>
		defineNativePage(
			"SmartAlerts",
			smartAlertsIslandFixturePage(answersOf(item, data), {
				nowMs: SMART_ALERTS_NOW,
				...seedOf(item),
			}),
			{
				...smartAlertsPageSpec,
				props: (route, envelope) => ({
					search: route.search,
					...envelope,
					// The read-only viewer's grants come from the session, as with Clerk.
					context: {
						...envelope.context,
						requiresSession: item === "read-only" || envelope.context.requiresSession,
						aiCardGate: item === "ai-card-gate" ? ("trial" as const) : null,
					},
				}),
			},
		),
})
