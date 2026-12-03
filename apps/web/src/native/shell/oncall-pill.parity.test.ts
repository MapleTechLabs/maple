// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's on-call pill, held to what the Foldkit shell draws (`shell/view-sidebar` `onCallPill`):
// `__parity__/oncall-<state>.html`. The rail's tooltip trigger is stubbed the same way in both (a
// plain tooltip trigger): the shared rail tooltip ports with the frame.
import { effectUiHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { OnCallStatus } from "../root/shell/oncall"
import { NO_TIP, OnCallPill, plainTip } from "./OnCallPill"

interface State {
	readonly name: string
	readonly status: OnCallStatus
	readonly isRail: boolean
}

const onCall = (until: { short: string; rest: string } | null, otherSchedules = 0): OnCallStatus => ({
	_tag: "OnCall",
	scheduleName: "Checkout primary",
	otherSchedules,
	until,
})

const STATES: ReadonlyArray<State> = [
	{ name: "on-call", status: onCall({ short: "Mon 09:00", rest: "(UTC), 25 Jan" }), isRail: false },
	{ name: "on-call-open-ended", status: onCall(null, 2), isRail: false },
	{ name: "not-on-call", status: { _tag: "NotOnCall" }, isRail: false },
	{ name: "no-schedules", status: { _tag: "NoSchedules" }, isRail: false },
	{ name: "rail-on-call", status: onCall({ short: "Mon 09:00", rest: "(UTC), 25 Jan" }), isRail: true },
	{ name: "rail-not-on-call", status: { _tag: "NotOnCall" }, isRail: true },
]

describe("on-call pill parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Effect UI pill holds it`, async () => {
			const html = await effectUiHtml((h) =>
				h.ul.children(
					OnCallPill(h, {
						status: state.status,
						tip: state.isRail ? plainTip : NO_TIP,
						isRail: state.isRail,
					}),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/oncall-${state.name}.html`)
		})
	})
})
