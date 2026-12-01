// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { encodePublicId, PublicIdPrefixes, V2AttributeMapping, V2Recommendation } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Effect, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ShowToast } from "../../app-requests"
import { recommendationFixtureProps } from "./fixtures"
import { CreateMapping, DismissRecommendation, ReadClock, RecommendationMessage } from "./messages"
import { RecommendationPageNoDeps } from "./RecommendationPage"

const UUID = "0199a062-0000-7000-8000-000000000003"
const props = recommendationFixtureProps("org_story")

const rename = Schema.decodeSync(V2Recommendation)({
	id: encodePublicId(PublicIdPrefixes.recommendation, UUID),
	object: "recommendation",
	number: 3,
	recommendation_key: "rename:peer.service",
	kind: "rename",
	source_key: "peer.service",
	canonical_key: "service.peer.name",
	status: "open",
	usage_count: 41_027,
	opened_at: "2026-09-26T12:00:00.000Z",
	updated_at: "2026-10-01T09:00:00.000Z",
	resolved_at: null,
})

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page entered, its clock read and its list answered with `rename`. */
const entered = Effect.gen(function* () {
	const s = yield* Story.make(RecommendationPageNoDeps, props)
	s.expectExact(ReadClock).resolve(ReadClock, RecommendationMessage.ReadClock({ nowMs: 0 }))
	s.loaded("list", [rename])
	return s
})

describe("recommendation page", () => {
	it("applies a rename as an ingest mapping and toasts the result", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(RecommendationMessage.ClickedApply()).expectExact(CreateMapping)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					payload: {
						name: "Rename peer.service → service.peer.name",
						source_context: "span",
						source_key: "peer.service",
						target_key: "service.peer.name",
						operation: "copy",
					},
				})
				assert.strictEqual(s.model.busy, "apply")
				// A second click while the write runs starts nothing.
				s.keepPending(CreateMapping)
					.send(RecommendationMessage.ClickedApply())
					.expectExact(CreateMapping)
				const mapping = Schema.decodeSync(V2AttributeMapping)({
					id: encodePublicId(
						PublicIdPrefixes.attributeMapping,
						"0199a062-0000-7000-8000-000000000009",
					),
					object: "attribute_mapping",
					name: "Rename peer.service → service.peer.name",
					source_context: "span",
					source_key: "peer.service",
					target_key: "service.peer.name",
					operation: "copy",
					enabled: true,
					created_at: "2026-10-01T09:00:00.000Z",
					updated_at: "2026-10-01T09:00:00.000Z",
				})
				s.resolve(CreateMapping, RecommendationMessage.SucceededApply({ mapping }))
				assert.strictEqual(s.model.busy, null)
				s.expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "success",
					title: "Mapping created: peer.service → service.peer.name",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("toasts a refused dismiss and clears the busy state", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(RecommendationMessage.ClickedDismiss()).expectExact(DismissRecommendation)
				s.resolve(
					DismissRecommendation,
					RecommendationMessage.FailedDismiss({ failure: toLoadFailure(new Error("refused")) }),
				)
				assert.strictEqual(s.model.busy, null)
				s.expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "error",
					title: "Couldn't dismiss recommendation",
					description: toLoadFailure(new Error("refused")).message,
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))
})
