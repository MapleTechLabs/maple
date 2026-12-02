// Baselines: the Foldkit Local errors page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/errors/message"
import type { Model } from "../../../page/errors/model"
import { init, update } from "../../../page/errors/update"
import { view } from "../../../page/errors/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import {
	FIXTURE_ERROR_FACETS,
	FIXTURE_ERROR_TRACES,
	FIXTURE_ERROR_TYPES,
	FIXTURE_SUMMARY,
} from "./errors-data"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

export type ErrorsState = Readonly<{
	name: string
	search?: string
	types: Answer<typeof FIXTURE_ERROR_TYPES>
	/** The first card opened, and its traces' answer. */
	opened?: Answer<typeof FIXTURE_ERROR_TRACES>
	tracesPresence?: PresenceState
}>

const answered = <A>(answer: Answer<A>, succeed: (value: A) => Message, fail: () => Message) =>
	answer === "pending" ? [] : answer === "failed" ? [fail()] : [succeed(answer.value)]

const settled = (state: ErrorsState) => {
	const context = testContext(
		"/errors",
		state.search ?? "",
		state.tracesPresence === undefined ? {} : { presence: { traces: state.tracesPresence } },
	)
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(init(page).model, Message.CompletedReadClock({ nowMs: TEST_NOW_MS }))
	const loaded = Arr.reduce(
		[
			...answered(
				state.types,
				(rows) =>
					Message.SucceededFetchByType({
						key: clocked.byType.key ?? "",
						rows,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchByType({ key: clocked.byType.key ?? "", failure: FAILURE }),
			),
			...answered(
				state.types === "failed"
					? "failed"
					: state.types === "pending"
						? "pending"
						: { value: FIXTURE_SUMMARY },
				(summary) =>
					Message.SucceededFetchSummary({
						key: clocked.summary.key ?? "",
						summary,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchSummary({ key: clocked.summary.key ?? "", failure: FAILURE }),
			),
			...answered(
				state.types === "failed"
					? "failed"
					: state.types === "pending"
						? "pending"
						: { value: FIXTURE_ERROR_FACETS },
				(facets) =>
					Message.SucceededFetchFacets({
						key: clocked.facets.key ?? "",
						facets,
						fetchedAtMs: TEST_NOW_MS,
					}),
				() => Message.FailedFetchFacets({ key: clocked.facets.key ?? "", failure: FAILURE }),
			),
		],
		clocked,
		step,
	)
	if (state.opened === undefined) return { model: loaded, context }
	const opened = step(loaded, Message.ClickedErrorType({ fingerprintHash: "fp-1" }))
	const key = opened.cards["fp-1"]?.traces.key ?? ""
	const model = Arr.reduce(
		answered(
			state.opened,
			(traces) =>
				Message.SucceededFetchTraces({
					fingerprintHash: "fp-1",
					key,
					traces,
					fetchedAtMs: TEST_NOW_MS,
				}),
			() => Message.FailedFetchTraces({ fingerprintHash: "fp-1", key, failure: FAILURE }),
		),
		opened,
		step,
	)
	return { model, context }
}

const LOADED = { value: FIXTURE_ERROR_TYPES }

export const ERRORS_STATES: ReadonlyArray<ErrorsState> = [
	{ name: "loading", types: "pending" },
	{ name: "loaded", types: LOADED },
	{ name: "filtered", search: "service=checkout&env=production&root=1", types: LOADED },
	{ name: "opened", types: LOADED, opened: { value: FIXTURE_ERROR_TRACES } },
	{ name: "opened-loading", types: LOADED, opened: "pending" },
	{ name: "opened-failed", types: LOADED, opened: "failed" },
	{ name: "opened-empty", types: LOADED, opened: { value: [] } },
	{ name: "none", types: { value: [] } },
	{ name: "empty-filtered", search: "service=checkout", types: { value: [] } },
	{ name: "no-traces", types: { value: [] }, tracesPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", types: "failed" },
]

describe("local errors baselines", () => {
	it.each(ERRORS_STATES)("$name", async (state) => {
		const { model, context } = settled(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
