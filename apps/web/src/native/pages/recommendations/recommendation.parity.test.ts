// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import {
	FIXTURE_UUID,
	type FixtureKind,
	type FixtureStatus,
	recommendationFixture,
	recommendationFixtureLayer,
} from "./fixtures"
import { RecommendationPageNoDeps } from "./RecommendationPage"

const html = (list: Parameters<typeof recommendationFixtureLayer>[0]) =>
	componentHtml(
		RecommendationPageNoDeps,
		{ recommendationKey: FIXTURE_UUID, orgId: "org_parity", timeZone: "UTC", requiresSession: false },
		recommendationFixtureLayer(list),
	)

describe("recommendation page parity", () => {
	it("draws the loading page", async () => {
		await expect(await html(null)).toMatchFileSnapshot("__parity__/loading.html")
	})

	it("draws the failed load", async () => {
		await expect(await html(Effect.fail(toLoadFailure(new Error("boom"))))).toMatchFileSnapshot(
			"__parity__/failed.html",
		)
	})

	it("draws a recommendation that is no longer listed", async () => {
		await expect(await html(Effect.succeed([]))).toMatchFileSnapshot("__parity__/not-found.html")
	})

	it("draws every kind in every status", async () => {
		const kinds: ReadonlyArray<FixtureKind> = ["rename", "double-emission", "naming"]
		const statuses: ReadonlyArray<FixtureStatus> = ["open", "dismissed", "applied", "resolved"]
		await Promise.all(
			Arr.flatMap(kinds, (kind) =>
				Arr.map(statuses, async (status) =>
					expect(
						await html(Effect.succeed([recommendationFixture(kind, status)])),
					).toMatchFileSnapshot(`__parity__/${kind}-${status}.html`),
				),
			),
		)
	})
})
