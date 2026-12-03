// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { AiCreditsPageNoDeps } from "./AiCreditsPage"
import {
	aiCreditsFixtureLayer,
	aiCreditsFixtureProps,
	aiCreditUsageFixture,
	emptyFixture,
	noReviewFixture,
	twoRepositoriesFixture,
} from "./fixtures"

const html = (usage: Parameters<typeof aiCreditsFixtureLayer>[0]) =>
	componentHtml(AiCreditsPageNoDeps, aiCreditsFixtureProps("org_parity"), aiCreditsFixtureLayer(usage))

describe("AI credits page parity", () => {
	it("loading", async () => {
		await expect(await html(null)).toMatchFileSnapshot("__parity__/loading.html")
	})
	it("failed", async () => {
		await expect(await html(Effect.fail(toLoadFailure(new Error("boom"))))).toMatchFileSnapshot(
			"__parity__/failed.html",
		)
	})
	it("empty", async () => {
		await expect(await html(Effect.succeed(emptyFixture()))).toMatchFileSnapshot("__parity__/empty.html")
	})
	it("loaded", async () => {
		await expect(await html(Effect.succeed(aiCreditUsageFixture()))).toMatchFileSnapshot(
			"__parity__/loaded.html",
		)
	})
	it("no review", async () => {
		await expect(await html(Effect.succeed(noReviewFixture()))).toMatchFileSnapshot(
			"__parity__/no-review.html",
		)
	})
	it("two repositories", async () => {
		await expect(await html(Effect.succeed(twoRepositoriesFixture()))).toMatchFileSnapshot(
			"__parity__/two-repositories.html",
		)
	})
})
