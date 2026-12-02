// Baselines: the Foldkit Local service detail page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/service-detail/message"
import type { Model } from "../../../page/service-detail/model"
import { init, update } from "../../../page/service-detail/update"
import { view } from "../../../page/service-detail/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import {
	FIXTURE_GOLDEN,
	FIXTURE_OPERATIONS,
	FIXTURE_OVERVIEW,
	FIXTURE_PROFILE,
	FIXTURE_SERIES,
	SERVICE_NAME,
} from "./detail-data"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

type State = Readonly<{
	name: string
	search?: string
	canGoBack?: boolean
	overview: Answer<typeof FIXTURE_OVERVIEW | null>
	operations?: Answer<typeof FIXTURE_OPERATIONS>
	series?: Answer<typeof FIXTURE_SERIES>
	golden?: Answer<typeof FIXTURE_GOLDEN>
	profile?: Answer<typeof FIXTURE_PROFILE | null>
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", overview: "pending", operations: "pending", golden: "pending", profile: "pending" },
	{ name: "loaded", overview: { value: FIXTURE_OVERVIEW }, canGoBack: true },
	{ name: "profile", overview: { value: FIXTURE_OVERVIEW }, profile: { value: FIXTURE_PROFILE } },
	{
		name: "sections-loading",
		overview: { value: FIXTURE_OVERVIEW },
		operations: "pending",
		golden: "pending",
		profile: "pending",
	},
	{
		name: "sections-failed",
		overview: { value: FIXTURE_OVERVIEW },
		operations: "failed",
		golden: "failed",
		profile: "failed",
	},
	{
		name: "no-operations",
		overview: { value: FIXTURE_OVERVIEW },
		operations: { value: [] },
		golden: { value: [] },
	},
	{ name: "quiet", overview: { value: null }, operations: { value: [] }, golden: { value: [] } },
	{
		name: "quiet-profile",
		search: "range=30d",
		overview: { value: null },
		operations: { value: [] },
		golden: { value: [] },
		profile: { value: FIXTURE_PROFILE },
	},
	{ name: "failed", overview: "failed", operations: "failed", golden: "failed", profile: "failed" },
]

const answered = <A>(answer: Answer<A>, succeed: (value: A) => Message, fail: () => Message) =>
	answer === "pending" ? [] : answer === "failed" ? [fail()] : [succeed(answer.value)]

const settled = (state: State) => {
	const context = testContext(`/services/${SERVICE_NAME}`, state.search ?? "", {
		canGoBack: state.canGoBack ?? false,
	})
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const at = { fetchedAtMs: TEST_NOW_MS }
	const clocked = step(
		{ ...init(page, SERVICE_NAME).model, themeColors: {}, chartRuntime: { _tag: "Ready" } },
		Message.CompletedReadClock({ nowMs: TEST_NOW_MS }),
	)
	// Each answer re-keys what follows it (the overview's first-seen, the top operations), so
	// every read is answered on the model the one before it left.
	const answer = (model: Model, pick: (model: Model) => ReadonlyArray<Message>) =>
		Arr.reduce(pick(model), model, step)
	const withOverview = answer(clocked, (m) =>
		answered(
			state.overview,
			(overview) => Message.SucceededFetchOverview({ key: m.overview.key ?? "", overview, ...at }),
			() => Message.FailedFetchOverview({ key: m.overview.key ?? "", failure: FAILURE }),
		),
	)
	const withOperations = answer(withOverview, (m) =>
		answered(
			state.operations ?? { value: FIXTURE_OPERATIONS },
			(operations) =>
				Message.SucceededFetchOperations({ key: m.operations.key ?? "", operations, ...at }),
			() => Message.FailedFetchOperations({ key: m.operations.key ?? "", failure: FAILURE }),
		),
	)
	const withSeries = answer(withOperations, (m) =>
		m.timeseries.key === null
			? []
			: answered(
					state.series ?? { value: FIXTURE_SERIES },
					(points) =>
						Message.SucceededFetchTimeseries({ key: m.timeseries.key ?? "", points, ...at }),
					() => Message.FailedFetchTimeseries({ key: m.timeseries.key ?? "", failure: FAILURE }),
				),
	)
	const withGolden = answer(withSeries, (m) =>
		answered(
			state.golden ?? { value: FIXTURE_GOLDEN },
			(rows) => Message.SucceededFetchGoldenSignals({ key: m.golden.key ?? "", rows, ...at }),
			() => Message.FailedFetchGoldenSignals({ key: m.golden.key ?? "", failure: FAILURE }),
		),
	)
	const loaded = answer(withGolden, (m) =>
		answered(
			state.profile ?? { value: null },
			(profile) => Message.SucceededFetchProfile({ key: m.profile.key ?? "", profile, ...at }),
			() => Message.FailedFetchProfile({ key: m.profile.key ?? "", failure: FAILURE }),
		),
	)
	return { model: loaded, context }
}

describe("local service detail baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settled(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
