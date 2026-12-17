// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { defineNativePage } from "../../island"
import { orgOf } from "../../kit/org-switcher-fixtures"
import { smartAlertsPageSpec } from "../../pages/alerts/smart"
import { type SmartAlertsAnswers, smartAlertsIslandFixturePage } from "../../pages/alerts/smart/fixtures"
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
	SMART_ALERTS_NOW,
	SMART_ALERTS_OLDER_ROWS,
	smartAlertsRows,
} from "../smart-alerts-fixture"

// `/lab/smart-alerts?item=<state>&data=worst`: the Smart Alerts shadow page (Effect UI) inside the
// real shell, over fixture reads for each worker state.

const ITEMS = [
	"populated",
	"loading",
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

/** An org in the shadow pilot, so the sidebar shows the Smart Alerts row. */
const PILOT_CLERK: ShellClerk = {
	maybeUserId: Option.none(),
	maybeUser: Option.none(),
	maybeOrganization: Option.some({
		...orgOf(ORG_ID, "Acme Inc"),
		flags: { ...orgOf(ORG_ID, "Acme Inc").flags, smartAlertsShadow: true },
	}),
	memberships: [],
	customer: undefined,
	customerReadAtMs: 0,
	maybeGrants: Option.none(),
}

const answersOf = (item: Item, data: LabData): SmartAlertsAnswers => {
	const rows = smartAlertsRows(data === "worst")
	const all = [...rows, ...SMART_ALERTS_OLDER_ROWS]
	const paged = pagesOf(rows, SMART_ALERTS_OLDER_ROWS)
	const none = pagesOf([])
	switch (item) {
		case "loading":
			return { status: null, page: () => null }
		case "waiting":
			return {
				status: Effect.succeed(SHADOW_WAITING),
				page: (...args) => Effect.succeed(none(...args)),
			}
		case "warming-up":
			return {
				status: Effect.succeed(SHADOW_WARMING_UP),
				page: (...args) => Effect.succeed(none(...args)),
			}
		case "quiet":
			return {
				status: Effect.succeed(shadowScoring([])),
				page: (...args) => Effect.succeed(none(...args)),
			}
		case "filtered-empty": {
			// The same org with no update stored: the Would update filter has nothing to list.
			const kept = Arr.filter(all, (row) => row.decision !== "update")
			return {
				status: Effect.succeed(shadowScoring(kept)),
				page: (...args) => Effect.succeed(pagesOf(kept)(...args)),
			}
		}
		case "stalled":
			return {
				status: Effect.succeed(shadowStalled(all)),
				page: (...args) => Effect.succeed(paged(...args)),
			}
		case "failed":
			return {
				status: Effect.fail(toLoadFailure(new Error("The API is down"))),
				page: () => Effect.fail(toLoadFailure(new Error("The API is down"))),
			}
		default:
			return {
				status: Effect.succeed(shadowScoring(all)),
				page: (...args) => Effect.succeed(paged(...args)),
			}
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
			smartAlertsIslandFixturePage(answersOf(item, data), { nowMs: SMART_ALERTS_NOW }),
			smartAlertsPageSpec,
		),
})
