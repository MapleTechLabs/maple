// Baselines: the Foldkit product analytics page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import type { Search } from "../../../page/product-analytics/definition"
import { Message } from "../../../page/product-analytics/message"
import type { Model } from "../../../page/product-analytics/model"
import { init, update } from "../../../page/product-analytics/update"
import { view } from "../../../page/product-analytics/view"
import { PARITY_STATES, type ParityAnswers, type ParityLocal } from "./parity-states"
import { FIXTURE_WINDOW } from "./fixture-data"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const step = (model: Model, message: Message) => update(model, message, context).model

/** The page entered on `search`, its window resolved and each read answered as given. */
const modelOf = (search: Search, answers: ParityAnswers, local: ParityLocal): Model => {
	const resolved = step(
		init({ search }, context).model,
		Message.CompletedResolveWindow({ window: FIXTURE_WINDOW, mode: "Load" }),
	)
	const answered = Arr.reduce(
		Arr.filter(answers, ([slot]) => resolved[slot].key !== null),
		resolved,
		(model, [slot, answer]) =>
			step(
				model,
				Message.CompletedFetch({
					slot,
					key: model[slot].key ?? "",
					result: answer === "failed" ? Result.fail(failure) : Result.succeed(answer),
				}),
			),
	)
	return Arr.reduce(
		[
			...(local.query === undefined ? [] : [Message.ChangedEventsQuery({ value: local.query })]),
			...(local.kind === undefined ? [] : [Message.PickedEventsKind({ kind: local.kind })]),
		],
		answered,
		step,
	)
}

describe("product analytics (Foldkit baselines)", () => {
	it.each(PARITY_STATES)("%s", async (name, search, answers, local) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(search, answers, local), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
