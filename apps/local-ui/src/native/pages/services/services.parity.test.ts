// Baselines: the Foldkit Local services page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/services/message"
import type { Model } from "../../../page/services/model"
import { init, update } from "../../../page/services/update"
import { view } from "../../../page/services/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import { FIXTURE_CATALOG } from "./services-data"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

type State = Readonly<{
	name: string
	search?: string
	catalog: Answer<typeof FIXTURE_CATALOG>
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", catalog: "pending" },
	{ name: "loaded", catalog: { value: FIXTURE_CATALOG } },
	{ name: "filtered", search: "env=production&ns=shop", catalog: { value: FIXTURE_CATALOG.slice(0, 2) } },
	{ name: "searched", search: "q=PAY", catalog: { value: FIXTURE_CATALOG } },
	{ name: "empty", catalog: { value: [] } },
	{ name: "empty-filtered", search: "q=nope", catalog: { value: FIXTURE_CATALOG } },
	{ name: "no-traces", catalog: { value: [] }, tracesPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", catalog: "failed" },
]

const answered = <A>(answer: Answer<A>, succeed: (value: A) => Message, fail: () => Message) =>
	answer === "pending" ? [] : answer === "failed" ? [fail()] : [succeed(answer.value)]

const settled = (state: State) => {
	const context = testContext(
		"/services",
		state.search ?? "",
		state.tracesPresence === undefined ? {} : { presence: { traces: state.tracesPresence } },
	)
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(init(page).model, Message.CompletedReadClock({ nowMs: TEST_NOW_MS }))
	const loaded = Arr.reduce(
		[
			...answered(
				state.catalog,
				(catalog) =>
					Message.SucceededFetchCatalog({
						key: clocked.catalog.key ?? "",
						catalog,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchCatalog({ key: clocked.catalog.key ?? "", failure: FAILURE }),
			),
			// The facets' read, apart from the rows' while a filter is set.
			...(clocked.unfiltered.key !== null && clocked.unfiltered.key !== clocked.catalog.key
				? answered(
						state.catalog === "pending" ? "pending" : { value: FIXTURE_CATALOG },
						(catalog) =>
							Message.SucceededFetchCatalog({
								key: clocked.unfiltered.key ?? "",
								catalog,
								fetchedAtMs: TEST_NOW_MS,
							}),
						() =>
							Message.FailedFetchCatalog({
								key: clocked.unfiltered.key ?? "",
								failure: FAILURE,
							}),
					)
				: []),
		],
		clocked,
		step,
	)
	return { model: loaded, context }
}

describe("local services baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settled(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
