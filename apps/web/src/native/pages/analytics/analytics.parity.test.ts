// Baselines: the Foldkit web analytics page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/analytics/message"
import type { Model } from "../../../page/analytics/model"
import { init, update } from "../../../page/analytics/update"
import { view } from "../../../page/analytics/view"
import { FIXTURE_NOW, FIXTURE_WINDOW } from "./fixture-data"
import { PARITY_STATES, type ParityAnswers, type ParityLocal, type ParityState } from "./parity-states"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const step = (model: Model, message: Message) => update(model, message, context).model

/** The page entered on `search`, its window resolved, presence read and each read answered as given. */
const modelOf = (
	search: ParityState[1],
	presence: ParityState[2],
	answers: ParityAnswers,
	local: ParityLocal,
): Model => {
	const resolved = step(
		step(init({ search }, context).model, Message.ResolvedThemeColors({ colors: {} })),
		Message.CompletedResolveWindow({ window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW, mode: "Load" }),
	)
	const present =
		presence === "loading"
			? resolved
			: step(resolved, Message.CompletedLoadSignalPresence({ result: Result.succeed(presence) }))
	const answered = Arr.reduce(answers, present, (model, [slot, answer]) =>
		model[slot].key === null
			? model
			: step(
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
			...(local.pickedMetric === undefined
				? []
				: [Message.PickedMetric({ metric: local.pickedMetric })]),
			...(local.searchMetric === undefined
				? []
				: [Message.PickedSearchMetric({ metric: local.searchMetric })]),
		],
		answered,
		step,
	)
}

describe("web analytics (Foldkit baselines)", () => {
	it.each(PARITY_STATES)("%s", async (name, search, presence, answers, local) => {
		const html = await foldkitHtml<Message>((h) =>
			view(modelOf(search, presence, answers, local), { context }, h),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
