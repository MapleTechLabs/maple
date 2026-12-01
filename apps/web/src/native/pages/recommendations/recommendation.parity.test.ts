// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { encodePublicId, PublicIdPrefixes, V2Recommendation } from "@maple/domain/http/v2"
import { componentHtml } from "@maple/views/parity/render"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { recommendationFixtureLayer } from "./fixtures"
import { RecommendationPageNoDeps } from "./RecommendationPage"

const UUID = "0199a062-0000-7000-8000-000000000003"

type Kind = "rename" | "double-emission" | "naming"
type Status = "open" | "dismissed" | "applied" | "resolved"

const rec = (kind: Kind, status: Status) =>
	Schema.decodeSync(V2Recommendation)({
		id: encodePublicId(PublicIdPrefixes.recommendation, UUID),
		object: "recommendation",
		number: 3,
		recommendation_key: `${kind}:peer.service`,
		kind,
		source_key: "peer.service",
		canonical_key: kind === "naming" ? null : "service.peer.name",
		status,
		usage_count: 41_027,
		opened_at: "2026-09-26T12:00:00.000Z",
		updated_at: "2026-10-01T09:00:00.000Z",
		resolved_at: null,
	})

const html = (list: Parameters<typeof recommendationFixtureLayer>[0]) =>
	componentHtml(
		RecommendationPageNoDeps,
		{ recommendationKey: UUID, orgId: "org_parity", timeZone: "UTC" },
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
		const kinds: ReadonlyArray<Kind> = ["rename", "double-emission", "naming"]
		const statuses: ReadonlyArray<Status> = ["open", "dismissed", "applied", "resolved"]
		await Promise.all(
			Arr.flatMap(kinds, (kind) =>
				Arr.map(statuses, async (status) =>
					expect(await html(Effect.succeed([rec(kind, status)]))).toMatchFileSnapshot(
						`__parity__/${kind}-${status}.html`,
					),
				),
			),
		)
	})
})
