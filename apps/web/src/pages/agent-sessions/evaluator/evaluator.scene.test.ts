import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { EVALS_NOW_MS, EVALS_WINDOW, FAITHFULNESS_DETAIL } from "../../../lab/agent-evals-fixture"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { EvaluatorPageNoDeps } from "./EvaluatorPage"

const footer = (scoreCount: number) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(EvaluatorPageNoDeps, {
					context: fixtureNativeContext({ orgId: "org_story", timeZone: "UTC" }),
					media: DESKTOP_MEDIA,
					name: "faithfulness",
					search: {},
				})
				s.loaded("window", { window: EVALS_WINDOW, nowMs: EVALS_NOW_MS })
				const { summary, scores } = FAITHFULNESS_DETAIL
				if (summary === undefined) throw new Error("the fixture has a summary")
				s.loaded("detail", {
					...FAITHFULNESS_DETAIL,
					summary: { ...summary, scoreCount: scoreCount === 0 ? scores.length : scoreCount },
				})
				const text = Locator.text("the newest failing and the newest others")
				if (scoreCount === 0) s.expect(text).toBeAbsent()
				else
					s.expect(
						Locator.text(`${scores.length} of 2.2K, the newest failing and the newest others`),
					).toExist()
			}),
		),
	)

it("the scores table says when it holds only some of the window's scores", async () => {
	await expect(footer(2_204)).resolves.toBeUndefined()
	await expect(footer(0)).resolves.toBeUndefined()
})
