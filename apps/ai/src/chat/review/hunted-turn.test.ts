import {
	DEFAULT_HUNTED_REVIEW_MODEL,
	DEFAULT_REVIEW_HUNT_MODEL,
	DEFAULT_REVIEW_MODEL,
	layerLlm,
} from "@maple/ai-platform/llm"
import { Effect, Option } from "effect"
import { assert, describe, it } from "@effect/vitest"
import { AGENTS } from "../agents"
import { makeHuntedTurn, resolveTurnModels } from "./hunted-turn"

const modelsOf = (hunts: boolean, agent: "pr-review" | "investigate" = "pr-review") =>
	resolveTurnModels({
		agent: AGENTS[agent],
		autonomous: true,
		settings: {},
		tags: { surface: "chat", orgId: "org_test", sessionId: "session", turnId: "turn" },
		picked: Effect.succeedNone,
		hunts,
	})

describe("resolveTurnModels", () => {
	it.effect("names a hunter and a cheaper pass only for a review that hunts", () =>
		Effect.gen(function* () {
			const hunting = yield* modelsOf(true)
			assert.strictEqual(Option.getOrUndefined(hunting.hunter)?.name, DEFAULT_REVIEW_HUNT_MODEL)
			assert.strictEqual(hunting.model.name, DEFAULT_HUNTED_REVIEW_MODEL)
			assert.strictEqual(hunting.unhunted.name, DEFAULT_REVIEW_MODEL)

			const ordinary = yield* modelsOf(false)
			assert.isTrue(Option.isNone(ordinary.hunter))
			assert.strictEqual(ordinary.model.name, DEFAULT_REVIEW_MODEL)

			assert.isTrue(Option.isNone((yield* modelsOf(true, "investigate")).hunter))
		}),
	)
})

describe("makeHuntedTurn", () => {
	it.effect("runs the pass on its usual model when there was nothing to hunt", () =>
		Effect.gen(function* () {
			const turn = makeHuntedTurn(yield* modelsOf(true))
			const start = yield* turn.start(AGENTS["pr-review"], "kickoff", Option.none())
			assert.strictEqual(start.text, "kickoff")
			assert.strictEqual(turn.model().name, DEFAULT_REVIEW_MODEL)
			assert.notProperty(turn.runOptions(), "bugHunted")
		}).pipe(Effect.provide(layerLlm({}))),
	)
})
