// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's on-call pill, held to what the Foldkit shell draws (`shell/view-sidebar` `onCallPill`):
// `__parity__/oncall-<state>.html`. The rail's tooltip trigger is stubbed the same way in both (a
// plain tooltip trigger): the shared rail tooltip ports with the frame.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { childAttributes } from "foldkit/html"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { Message as ShellMessage } from "../../shell/message"
import type { OnCallStatus } from "../../shell/oncall"
import {
	NO_TIP as FOLDKIT_NO_TIP,
	onCallPill,
	type RailTip as FoldkitRailTip,
} from "../../shell/view-sidebar"
import { NO_TIP, OnCallPill } from "./OnCallPill"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { tooltipTrigger as foldkitTooltipTrigger } from "@maple/views/ui/tooltip-host"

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
		it(`${state.name}: the Foldkit baseline`, async () => {
			const html = await foldkitHtml<ShellMessage>((h) => {
				const stub: FoldkitRailTip = (title) => childAttributes(foldkitTooltipTrigger(h, title))
				return h.ul(
					[],
					onCallPill(h, state.status, state.isRail ? stub : FOLDKIT_NO_TIP, state.isRail),
				)
			})
			await expect(html).toMatchFileSnapshot(`__parity__/oncall-${state.name}.html`)
		})
		it(`${state.name}: the Effect UI pill holds it`, async () => {
			const html = await effectUiHtml((h) =>
				h.ul.children(
					OnCallPill(h, {
						status: state.status,
						tip: state.isRail ? (title) => tooltipTrigger(title) : NO_TIP,
						isRail: state.isRail,
					}),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/oncall-${state.name}.html`)
		})
	})
})
