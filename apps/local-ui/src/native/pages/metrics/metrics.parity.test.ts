// Baselines: the Foldkit Local metrics page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/metrics/message"
import type { Model } from "../../../page/metrics/model"
import { init, update } from "../../../page/metrics/update"
import { view } from "../../../page/metrics/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import {
	FIXTURE_METRICS_LIST,
	FIXTURE_METRICS_SUMMARY,
	FIXTURE_SPARKLINES,
	FIXTURE_THEME,
} from "./metrics-data"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

type State = Readonly<{
	name: string
	search?: string
	list: Answer<typeof FIXTURE_METRICS_LIST>
	sparklines?: Answer<typeof FIXTURE_SPARKLINES>
	metricsPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", list: "pending" },
	{ name: "loaded", list: { value: FIXTURE_METRICS_LIST } },
	{ name: "sparklines-loading", list: { value: FIXTURE_METRICS_LIST }, sparklines: "pending" },
	{ name: "sparklines-failed", list: { value: FIXTURE_METRICS_LIST }, sparklines: "failed" },
	{
		name: "filtered",
		search: "service=checkout&type=gauge&q=memory",
		list: { value: FIXTURE_METRICS_LIST },
	},
	{ name: "empty", list: { value: { entries: [], serviceFacets: [] } } },
	{ name: "empty-filtered", search: "service=nope", list: { value: FIXTURE_METRICS_LIST } },
	{
		name: "no-metrics",
		list: { value: { entries: [], serviceFacets: [] } },
		metricsPresence: { status: "absent", lastSeenMs: null },
	},
	{ name: "failed", list: "failed" },
]

const answered = <A>(answer: Answer<A>, succeed: (value: A) => Message, fail: () => Message) =>
	answer === "pending" ? [] : answer === "failed" ? [fail()] : [succeed(answer.value)]

export const settledMetrics = (state: State) => {
	const context = testContext(
		"/metrics",
		state.search ?? "",
		state.metricsPresence === undefined ? {} : { presence: { metrics: state.metricsPresence } },
	)
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(
		{ ...init(page).model, themeColors: FIXTURE_THEME, chartRuntime: { _tag: "Ready" } },
		Message.CompletedReadClock({ nowMs: TEST_NOW_MS }),
	)
	const listed = Arr.reduce(
		[
			...answered(
				state.list,
				(data) =>
					Message.SucceededFetchList({
						key: clocked.list.key ?? "",
						data,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchList({ key: clocked.list.key ?? "", failure: FAILURE }),
			),
			...answered(
				state.list === "pending" ? "pending" : { value: FIXTURE_METRICS_SUMMARY },
				(rows) =>
					Message.SucceededFetchSummary({
						key: clocked.summary.key ?? "",
						rows,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchSummary({ key: clocked.summary.key ?? "", failure: FAILURE }),
			),
		],
		clocked,
		step,
	)
	const loaded = Arr.reduce(
		state.list === "pending" || state.list === "failed"
			? []
			: answered(
					state.sparklines ?? { value: FIXTURE_SPARKLINES },
					(sparklines) =>
						Message.SucceededFetchSparklines({
							key: listed.sparklines.key ?? "",
							sparklines,
							fetchedAtMs: TEST_NOW_MS,
						}),
					() =>
						Message.FailedFetchSparklines({ key: listed.sparklines.key ?? "", failure: FAILURE }),
				),
		listed,
		step,
	)
	return { model: loaded, context }
}

describe("local metrics baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settledMetrics(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
