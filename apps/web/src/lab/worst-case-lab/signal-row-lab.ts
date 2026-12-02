// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { nativeLabPage } from "../../native/lab"
import { HubMessage } from "../../native/pages/errors/hub-messages"
import { SignalRow } from "../../native/pages/errors/hub-rows"
import { buildErrorsLabFixture } from "../errors-fixture"
import { errorSignal } from "../worst-case-docs"
import { WorstCaseMode } from "./model"

// The errors list's signal row (Effect UI) on the worst-case lab's fixture: one row, as a member.

const SignalRowLab = Html.component({
	name: "WorstCaseSignalRow",
	props: Schema.Struct({ mode: WorstCaseMode, nowMs: Schema.Number, timeZone: Schema.String }),
	model: Schema.Struct({}),
	message: HubMessage,
}).make({
	init: () => ({}),
	// The lab shows the row; what it asks for goes nowhere.
	update: ($) => $.model,
	view: (h) => {
		const { mode, nowMs, timeZone } = h.props
		const fixture = buildErrorsLabFixture(nowMs)
		const base = fixture.signals[0]
		return h.div.attr("role", "list").children(
			base === undefined
				? null
				: h.div.attr("role", "listitem").children(
						SignalRow(h, errorSignal(mode, base), {
							isSelected: false,
							isSelecting: false,
							isFocused: false,
							timeZone,
							nowMs,
							sparkWindow: fixture.sparkWindow,
							picker: null,
							canTriage: true,
						}),
					),
		)
	},
})

const pages = new Map<string, ReturnType<typeof nativeLabPage>>()

/** The row for this mode and clock, mounted once per pair. */
export const signalRowLab = (mode: WorstCaseMode, nowMs: number, timeZone: string) => {
	const name = `wc-signal-row-${mode}-${nowMs}`
	const existing = pages.get(name)
	if (existing !== undefined) return existing
	const page = nativeLabPage(name, SignalRowLab, { mode, nowMs, timeZone })
	pages.set(name, page)
	return page
}
