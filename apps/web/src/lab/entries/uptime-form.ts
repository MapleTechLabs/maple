// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UptimeMonitorPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import { defineNativePage } from "../../native/island"
import { uptimeFormPageSpec } from "../../native/pages/alerts/uptime-form"
import type { UptimeFormModel } from "../../native/pages/alerts/uptime-form/def"
import { changedText, configKey, named } from "../../native/pages/alerts/uptime-form/edit"
import {
	type UptimeFormAnswers,
	uptimeFormIslandFixturePage,
} from "../../native/pages/alerts/uptime-form/fixtures"
import { FAILED_TEST, PASSED_TEST } from "../../native/pages/alerts/uptime-form/states"
import { destinationRow } from "../../native/model/kit/alert-test-rows"
import type { MonitorAllowance } from "../../native/model/kit/billing/uptime-allowance"
import { emptyForm, type Form } from "../../native/model/kit/uptime/form"
import { httpMonitor } from "../../native/model/kit/uptime/test-monitors"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/uptime-form?item=<state>&data=worst`: the uptime monitor form (Effect UI) inside the real shell,
// over fixtures. `billed`, `last` and `trial` are the plan's monitor allowance; `heartbeat` a nightly
// cron job filled in as the docs walk through it; `member` is told which permission the form needs.

const ITEMS = [
	"new",
	"ready",
	"test-passed",
	"test-failed",
	"tcp",
	"dns",
	"heartbeat",
	"billed",
	"last",
	"trial",
	"save-failed",
	"edit",
	"member",
] as const
type Item = (typeof ITEMS)[number]

/** The org's monitor balance: past the included 10, the last one, a trial at its cap, or well under it. */
const allowanceOf = (item: Item): MonitorAllowance => ({
	included: 10,
	used: item === "billed" ? 12 : item === "last" ? 9 : item === "trial" ? 10 : 3,
	isBilledPastIncluded: item !== "trial",
})
const EDITED = httpMonitor()
const WORST_URL =
	"https://checkout-gateway.eu-west-1.internal-payments.acme-corporation.example.com/v2/health/deep?include=dependencies"

const answersOf = (item: Item): UptimeFormAnswers => {
	const answers: UptimeFormAnswers = {
		grants: Policy.grantsOf([item === "member" ? "org:member" : "org:engineer"]),
		services: ["billing", "checkout", "search"],
		timeZones: ["UTC", "America/New_York", "Europe/Berlin", "Asia/Tokyo"],
		destinations: [destinationRow()],
		allowance: allowanceOf(item),
	}
	return item === "edit" ? { ...answers, existing: Effect.succeed(EDITED) } : answers
}

type Edit = (form: Form) => Form
const typed =
	(field: Parameters<typeof changedText>[1], value: string): Edit =>
	(form) =>
		changedText(form, field, value)
const formOf = (...edits: ReadonlyArray<Edit>) => Arr.reduce(edits, emptyForm(), (form, edit) => edit(form))

const seedOf = (item: Item, data: LabData): Partial<UptimeFormModel> => {
	const url = data === "worst" ? WORST_URL : "https://api.acme.dev/checkout/health"
	const ready = formOf(typed("url", url))
	const tested = { form: ready, testedConfig: configKey(ready) }
	switch (item) {
		case "new":
		case "edit":
		case "member":
			return {}
		case "ready":
		case "billed":
		case "last":
		case "trial":
			return { form: ready }
		case "test-passed":
			return { ...tested, testResult: PASSED_TEST }
		case "test-failed":
			return { ...tested, testResult: FAILED_TEST }
		case "save-failed":
			return { form: ready, saveFailure: toLoadFailure(new Error("The API is down")) }
		case "tcp":
			return {
				form: formOf(
					(form) => named({ ...form, kind: "tcp" }),
					typed("host", "db.acme.dev"),
					typed("port", "5432"),
				),
			}
		case "dns":
			return {
				form: formOf(
					(form) => named({ ...form, kind: "dns" }),
					typed("hostname", "acme.dev"),
					typed("expected", "203.0.113.7"),
				),
			}
		case "heartbeat":
			return {
				form: formOf(
					(form) => named({ ...form, kind: "heartbeat" }),
					typed("name", "nightly-billing-export"),
					(form) => ({ ...form, scheduleMode: "cron" }),
				),
			}
	}
}

export const lab = nativeShellLab("Uptime monitor form", {
	path: "/lab/uptime-form",
	items: ITEMS,
	route: AppRoute.AlertsUptimeNew({ search: {} }),
	orgId: "org_lab_uptime_form",
	page: (item, data) =>
		defineNativePage(
			"AlertsUptimeNew",
			uptimeFormIslandFixturePage(answersOf(item), seedOf(item, data)),
			{
				...uptimeFormPageSpec,
				// The edit state reads the route the edit link opens.
				props: (route, envelope) => ({
					search:
						item === "edit"
							? { monitorId: Schema.encodeSync(UptimeMonitorPublicId)(EDITED.id) }
							: route.search,
					...envelope,
					// The grants come from the session, as with Clerk.
					context: { ...envelope.context, requiresSession: true },
				}),
			},
		),
})
