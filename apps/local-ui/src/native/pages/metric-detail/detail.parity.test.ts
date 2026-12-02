// Baselines: the Foldkit Local metric detail page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/metric-detail/message"
import type { Model } from "../../../page/metric-detail/model"
import { init, update } from "../../../page/metric-detail/update"
import { view } from "../../../page/metric-detail/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import type { MetricEntry } from "../metrics/catalog"
import {
	FIXTURE_BREAKDOWN,
	FIXTURE_COUNTER,
	FIXTURE_GAUGE,
	FIXTURE_HISTOGRAM,
	FIXTURE_SERIES,
} from "./detail-data"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

type State = Readonly<{
	name: string
	search?: string
	canGoBack?: boolean
	entry: Answer<MetricEntry | null>
	series?: Answer<typeof FIXTURE_SERIES>
	breakdown?: Answer<typeof FIXTURE_BREAKDOWN>
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", entry: "pending" },
	{ name: "loaded", entry: { value: FIXTURE_GAUGE } },
	{ name: "counter", entry: { value: FIXTURE_COUNTER }, canGoBack: true },
	{ name: "histogram", entry: { value: FIXTURE_HISTOGRAM } },
	{ name: "dependents-loading", entry: { value: FIXTURE_GAUGE }, series: "pending", breakdown: "pending" },
	{ name: "dependents-failed", entry: { value: FIXTURE_GAUGE }, series: "failed", breakdown: "failed" },
	{
		name: "no-datapoints",
		entry: { value: FIXTURE_GAUGE },
		series: { value: [] },
		breakdown: { value: [] },
	},
	{ name: "not-found", entry: { value: null } },
	{ name: "not-found-widest", search: "range=30d", entry: { value: null } },
	{ name: "failed", entry: "failed" },
]

export const metricNameOf = (state: State) =>
	state.entry !== "pending" && state.entry !== "failed" && state.entry.value !== null
		? state.entry.value.metricName
		: FIXTURE_GAUGE.metricName

const answered = <A>(answer: Answer<A>, succeed: (value: A) => Message, fail: () => Message) =>
	answer === "pending" ? [] : answer === "failed" ? [fail()] : [succeed(answer.value)]

const settled = (state: State) => {
	const metricName = metricNameOf(state)
	const context = testContext(`/metrics/${metricName}`, state.search ?? "", {
		canGoBack: state.canGoBack ?? false,
	})
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(
		{ ...init(page, metricName).model, themeColors: {}, chartRuntime: { _tag: "Ready" } },
		Message.CompletedReadClock({ nowMs: TEST_NOW_MS }),
	)
	const withEntry = Arr.reduce(
		answered(
			state.entry,
			(entry) =>
				Message.SucceededFetchEntry({
					key: clocked.entry.key ?? "",
					entry,
					fetchedAtMs: TEST_NOW_MS,
				}),
			() => Message.FailedFetchEntry({ key: clocked.entry.key ?? "", failure: FAILURE }),
		),
		clocked,
		step,
	)
	const isLoaded = state.entry !== "pending" && state.entry !== "failed" && state.entry.value !== null
	const loaded = Arr.reduce(
		isLoaded
			? [
					...answered(
						state.series ?? { value: FIXTURE_SERIES },
						(points) =>
							Message.SucceededFetchTimeseries({
								key: withEntry.timeseries.key ?? "",
								points,
								fetchedAtMs: TEST_NOW_MS,
							}),
						() =>
							Message.FailedFetchTimeseries({
								key: withEntry.timeseries.key ?? "",
								failure: FAILURE,
							}),
					),
					...answered(
						state.breakdown ?? { value: FIXTURE_BREAKDOWN },
						(rows) =>
							Message.SucceededFetchBreakdown({
								key: withEntry.breakdown.key ?? "",
								rows,
								fetchedAtMs: TEST_NOW_MS,
							}),
						() =>
							Message.FailedFetchBreakdown({
								key: withEntry.breakdown.key ?? "",
								failure: FAILURE,
							}),
					),
				]
			: [],
		withEntry,
		step,
	)
	return { model: loaded, context }
}

describe("local metric detail baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settled(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
