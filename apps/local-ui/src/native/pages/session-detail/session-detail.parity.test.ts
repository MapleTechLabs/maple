// Baselines: the Foldkit Local session page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/session-detail/message"
import type { Model } from "../../../page/session-detail/model"
import { init, update } from "../../../page/session-detail/update"
import { view } from "../../../page/session-detail/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import {
	ACTIVE_DETAIL,
	FIXTURE_DETAIL,
	FIXTURE_TRACES,
	FIXTURE_TRANSCRIPT,
	SESSION_ID,
} from "./detail-fixtures"

const FAILURE = toLoadFailure(new Error("chDB is not running"))
const CONTEXT = testContext(`/sessions/${SESSION_ID}`)

type Answer<A> = "pending" | "failed" | Readonly<{ value: A }>

type Answers = Readonly<{
	detail: Answer<typeof FIXTURE_DETAIL | typeof ACTIVE_DETAIL | null>
	transcript?: Answer<typeof FIXTURE_TRANSCRIPT>
	traces?: Answer<typeof FIXTURE_TRACES>
}>

const settled = (answers: Answers): Model => {
	const page = pageContext(CONTEXT)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const opened = step(init(page, SESSION_ID).model, Message.CompletedReadClock({ nowMs: TEST_NOW_MS }))
	const detailed = Arr.reduce(
		answers.detail === "pending"
			? []
			: answers.detail === "failed"
				? [Message.FailedFetchDetail({ key: opened.detail.key ?? "", failure: FAILURE })]
				: [
						Message.SucceededFetchDetail({
							key: opened.detail.key ?? "",
							detail: answers.detail.value,
							fetchedAtMs: TEST_NOW_MS,
						}),
					],
		opened,
		step,
	)
	const transcript = answers.transcript ?? "pending"
	const traces = answers.traces ?? "pending"
	const messages: ReadonlyArray<Message> = [
		...(transcript === "pending"
			? []
			: transcript === "failed"
				? [Message.FailedFetchTranscript({ key: detailed.transcript.key ?? "", failure: FAILURE })]
				: [
						Message.SucceededFetchTranscript({
							key: detailed.transcript.key ?? "",
							events: transcript.value,
							fetchedAtMs: TEST_NOW_MS,
						}),
					]),
		...(traces === "pending"
			? []
			: traces === "failed"
				? [Message.FailedFetchTraces({ key: detailed.traces.key ?? "", failure: FAILURE })]
				: [
						Message.SucceededFetchTraces({
							key: detailed.traces.key ?? "",
							traces: traces.value,
							fetchedAtMs: TEST_NOW_MS,
						}),
					]),
	]
	return Arr.reduce(messages, detailed, step)
}

export const SESSION_DETAIL_STATES: ReadonlyArray<Readonly<{ name: string; answers: Answers }>> = [
	{ name: "loading", answers: { detail: "pending" } },
	{ name: "failed", answers: { detail: "failed" } },
	{ name: "not-found", answers: { detail: { value: null } } },
	{
		name: "loaded",
		answers: {
			detail: { value: FIXTURE_DETAIL },
			transcript: { value: FIXTURE_TRANSCRIPT },
			traces: { value: FIXTURE_TRACES },
		},
	},
	{ name: "parts-loading", answers: { detail: { value: FIXTURE_DETAIL } } },
	{
		name: "transcript-failed",
		answers: { detail: { value: FIXTURE_DETAIL }, transcript: "failed", traces: "failed" },
	},
	{ name: "active-empty", answers: { detail: { value: ACTIVE_DETAIL }, transcript: { value: [] } } },
]

describe("local session detail baselines", () => {
	it.each(SESSION_DETAIL_STATES)("$name", async (state) => {
		const html = await foldkitPageHtml(view, settled(state.answers), CONTEXT)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
