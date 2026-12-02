// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { schedulePageSpec } from "../../native/pages/alerts/schedule"
import { scheduleIslandFixturePage } from "../../native/pages/alerts/schedule/fixtures"
import {
	DEFAULT_RAW_ID,
	type ScheduleAnswers,
	SCHEDULE_STATES,
} from "../../native/pages/alerts/schedule/states"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/schedule?item=<state>&data=worst`: the on-call schedule page (Effect UI) inside the real
// shell, over the same answers its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"loading",
	"dst-week",
	"departed",
	"nobody-on-call",
	"four-weeks",
	"shifts-failed",
	"overrides-failed",
	"override",
	"override-issue",
	"delete-override",
	"feed-on",
	"feed-made",
	"feed-replace",
	"member",
	"not-found",
] as const

const WORST_NAME = "Checkout and payments primary rotation for the EU cluster, weekdays and long weekends"

const answersOf = (item: (typeof ITEMS)[number], data: LabData): ScheduleAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(SCHEDULE_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): ScheduleAnswers => ({}),
	)
	return data === "worst" && found.schedule !== undefined && "ok" in found.schedule
		? { ...found, schedule: { ok: { ...found.schedule.ok, name: WORST_NAME } } }
		: found
}

export const lab = nativeShellLab("On-call schedule page", {
	path: "/lab/schedule",
	items: ITEMS,
	route: AppRoute.AlertsSchedule({ scheduleId: DEFAULT_RAW_ID, search: {} }),
	orgId: "org_lab_schedule",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("AlertsSchedule", scheduleIslandFixturePage(answers), {
			...schedulePageSpec,
			props: (_route, envelope) => ({
				scheduleId: answers.rawScheduleId ?? DEFAULT_RAW_ID,
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
