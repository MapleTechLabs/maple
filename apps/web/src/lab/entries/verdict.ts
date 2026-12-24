import { UiSchema } from "effect/ui"
import { Html as EffectHtml } from "effect/ui/html"
import { DateTime, Array as Arr, Schema } from "effect"
import { DashboardPage } from "../../kit/DashboardPage"
import { VerdictCard } from "../../pages/investigations/detail/view-verdict"
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { VERDICT_LAB_CASES } from "../verdict-fixture"

// `/lab/verdict`: the verdict card and run-progress feed (Effect UI) in every state an
// investigation presents them in, inside the real shell.

/** One case's card, a component of its own: the running cases each count time under the same key. */
const VerdictCase = EffectHtml.component({
	name: "VerdictCase",
	props: Schema.Struct({ index: Schema.Number, nowMs: Schema.Number }),
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) => VerdictCard(h, Arr.getUnsafe(VERDICT_LAB_CASES, h.props.index).investigation, h.props.nowMs),
})

const Verdicts = EffectHtml.component({
	name: "VerdictLab",
	props: Schema.Struct({ nowMs: Schema.Number }),
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) =>
		DashboardPage(h, {}, [
			h.div.class("flex flex-col gap-10 py-2").children(
				Arr.map(VERDICT_LAB_CASES, (entry, index) =>
					h.section
						.key(entry.key)
						.class("flex flex-col gap-3")
						.children(
							h.header
								.class("flex flex-col gap-1")
								.children(
									h.h2.class("text-sm font-semibold text-foreground").children(entry.title),
									h.p
										.class("max-w-3xl text-xs leading-5 text-muted-foreground")
										.children(entry.note),
								),
							VerdictCase(h, { key: entry.key, props: { index, nowMs: h.props.nowMs } }),
						),
				),
			),
		]),
})

// The running cases count from the moment the lab opened.
export const lab = nativeShellLab("Verdict", {
	path: "/lab/verdict",
	items: ["all"],
	route: AppRoute.NotFound({ path: "/lab/verdict" }),
	orgId: "org_lab_verdict",
	stateBar: false,
	page: () =>
		labShellPage("LabVerdict", Verdicts, { nowMs: DateTime.nowUnsafe().epochMilliseconds }, [
			{ label: "Verdict Lab" },
		]),
})
