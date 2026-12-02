// Baselines: the Foldkit /settings/billing/ai-credits page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/settings/ai-credits/message"
import type { Model } from "../../../../page/settings/ai-credits/model"
import { init, update } from "../../../../page/settings/ai-credits/update"
import { view } from "../../../../page/settings/ai-credits/view"
import { aiCreditUsageFixture, emptyFixture, noReviewFixture, twoRepositoriesFixture } from "./fixtures"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

const entered = init({ _tag: "BillingAiCredits" }, context).model
const settled = (result: Parameters<typeof Message.CompletedFetchUsage>[0]["result"]) =>
	update(entered, Message.CompletedFetchUsage({ result }), context).model

describe("Foldkit AI credits page baselines", () => {
	it("loading", async () => {
		await expect(await html(entered)).toMatchFileSnapshot("__parity__/loading.html")
	})
	it("failed", async () => {
		await expect(
			await html(settled(Result.fail(toLoadFailure(new Error("boom"))))),
		).toMatchFileSnapshot("__parity__/failed.html")
	})
	it("empty", async () => {
		await expect(await html(settled(Result.succeed(emptyFixture())))).toMatchFileSnapshot(
			"__parity__/empty.html",
		)
	})
	it("loaded", async () => {
		await expect(await html(settled(Result.succeed(aiCreditUsageFixture())))).toMatchFileSnapshot(
			"__parity__/loaded.html",
		)
	})
	it("no review", async () => {
		await expect(await html(settled(Result.succeed(noReviewFixture())))).toMatchFileSnapshot(
			"__parity__/no-review.html",
		)
	})
	it("two repositories", async () => {
		await expect(await html(settled(Result.succeed(twoRepositoriesFixture())))).toMatchFileSnapshot(
			"__parity__/two-repositories.html",
		)
	})
})
