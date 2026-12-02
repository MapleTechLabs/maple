// Baselines: the Foldkit Local traces list's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/traces/message"
import type { Model } from "../../../page/traces/model"
import { init, update } from "../../../page/traces/update"
import { view } from "../../../page/traces/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import { FIXTURE_FACETS, FIXTURE_PAGE, FIXTURE_SHORT_PAGE } from "./traces-data"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

type State = Readonly<{
	name: string
	search?: string
	page: Answer<ReadonlyArray<(typeof FIXTURE_PAGE)[number]>>
	facets?: Answer<typeof FIXTURE_FACETS>
	isLoadingMore?: boolean
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", page: "pending", facets: "pending" },
	{ name: "loaded", page: { value: FIXTURE_PAGE } },
	{ name: "loading-more", page: { value: FIXTURE_PAGE }, isLoadingMore: true },
	{ name: "short", page: { value: FIXTURE_SHORT_PAGE }, facets: "pending" },
	{
		name: "filtered",
		search: "service=web&errors=1&method=GET&status=500&env=production&minDur=50&maxDur=2000&q=cart",
		page: { value: FIXTURE_SHORT_PAGE },
	},
	{
		name: "span-scope",
		search: "scope=spans&service=checkout&span=charge%20card",
		page: { value: FIXTURE_SHORT_PAGE },
	},
	{ name: "span-scope-search", search: "scope=spans&q=charge", page: { value: FIXTURE_SHORT_PAGE } },
	{ name: "empty", page: { value: [] } },
	{ name: "empty-filtered", search: "service=nope", page: { value: [] } },
	{ name: "no-traces", page: { value: [] }, tracesPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", page: "failed", facets: "failed" },
]

const answered = <A>(answer: Answer<A>, succeed: (value: A) => Message, fail: () => Message) =>
	answer === "pending" ? [] : answer === "failed" ? [fail()] : [succeed(answer.value)]

export const settledTraces = (state: State) => {
	const context = testContext(
		"/traces",
		state.search ?? "",
		state.tracesPresence === undefined ? {} : { presence: { traces: state.tracesPresence } },
	)
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(init(page).model, Message.CompletedReadClock({ nowMs: TEST_NOW_MS }))
	const loaded = Arr.reduce(
		[
			...answered(
				state.page,
				(rows) =>
					Message.SucceededFetchTraces({
						key: clocked.traces.key ?? "",
						data: { pages: [rows], hasNextPage: rows.length === 25 },
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchTraces({ key: clocked.traces.key ?? "", failure: FAILURE }),
			),
			...answered(
				state.facets ?? { value: FIXTURE_FACETS },
				(facets) =>
					Message.SucceededFetchFacets({
						key: clocked.facets.key ?? "",
						facets,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchFacets({ key: clocked.facets.key ?? "", failure: FAILURE }),
			),
			...(state.isLoadingMore === true ? [Message.ClickedLoadMore()] : []),
		],
		clocked,
		step,
	)
	return { model: loaded, context }
}

describe("local traces baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settledTraces(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
