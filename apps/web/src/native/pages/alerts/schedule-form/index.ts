// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SCHEDULE_FORM_BREADCRUMBS, ScheduleFormProps } from "./def"
import { ScheduleFormPage } from "./ScheduleFormPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const scheduleFormPageSpec: NativePageSpec<"AlertsScheduleNew", ScheduleFormProps> = {
	routes: ["AlertsScheduleNew"],
	// One instance per schedule being edited, or the new one.
	key: (route) => route.search.scheduleId ?? "new",
	propsSchema: ScheduleFormProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: SCHEDULE_FORM_BREADCRUMBS,
}

/** `/alerts/schedules/new`. */
export const page = defineNativePage("AlertsScheduleNew", ScheduleFormPage, scheduleFormPageSpec)
