// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SCHEDULE_BREADCRUMBS, ScheduleProps } from "./def"
import { SchedulePage } from "./SchedulePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const schedulePageSpec: NativePageSpec<"AlertsSchedule", ScheduleProps> = {
	routes: ["AlertsSchedule"],
	// One instance per schedule.
	key: (route) => route.scheduleId,
	propsSchema: ScheduleProps,
	props: (route, envelope) => ({ scheduleId: route.scheduleId, ...envelope }),
	breadcrumbs: SCHEDULE_BREADCRUMBS,
}

/** `/alerts/schedules/$scheduleId`. */
export const page = defineNativePage("AlertsSchedule", SchedulePage, schedulePageSpec)
