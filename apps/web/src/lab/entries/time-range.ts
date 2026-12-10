// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Clock, Effect, Option } from "effect"
import { readEffectiveTimeZone, readSelectedTimeZone } from "../../platform/time-zone"
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { TimeRangeLab } from "../time-range-lab"

// `/lab/time-range`: the time range picker (Effect UI) over plain state, inside the real shell.

export const lab = nativeShellLab("Time range picker", {
	path: "/lab/time-range",
	items: ["picker"],
	route: AppRoute.NotFound({ path: "/lab/time-range" }),
	orgId: "org_lab_time_range",
	stateBar: false,
	page: () =>
		labShellPage(
			"LabTimeRange",
			TimeRangeLab,
			Effect.runSync(
				Effect.all({
					nowMs: Clock.currentTimeMillis,
					selectedTimeZone: Effect.map(readSelectedTimeZone, Option.getOrNull),
					effectiveTimeZone: readEffectiveTimeZone,
				}),
			),
			[{ label: "Lab" }, { label: "Time range picker" }],
		),
})
