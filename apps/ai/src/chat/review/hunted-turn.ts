/**
 * Which models a turn runs on, and whether its review was hunted: the turn runner's side of
 * `./bug-hunt`. A hunted review's pass has little left to do and runs on a cheaper model; one whose
 * hunt came to nothing is an ordinary review again, on the model it would have had.
 */
import {
	type LlmCallTags,
	type LlmSettings,
	type ResolvedModel,
	resolveReviewHuntModel,
	resolveReviewModel,
	resolveTriageModel,
} from "@maple/ai-platform/llm"
import type { PrReviewModel } from "@maple/domain/http"
import { Effect, Option } from "effect"
import type { AgentDefinition } from "../agents"
import { type BugHuntInput, withBugHunt } from "./bug-hunt"

export interface TurnModels {
	/** The turn's model: after a hunt, the one that checks what it found and finishes the review. */
	readonly model: ResolvedModel
	/** What the pass runs on when there was no hunt, or it came to nothing. */
	readonly unhunted: ResolvedModel
	/** The hunters' model, when the turn is to hunt. */
	readonly hunter: Option.Option<ResolvedModel>
}

export const resolveTurnModels = <E, R>(input: {
	readonly agent: AgentDefinition
	readonly autonomous: boolean
	readonly settings: LlmSettings
	readonly tags: LlmCallTags
	/** The organization's pick for pull request work. */
	readonly picked: Effect.Effect<Option.Option<PrReviewModel>, E, R>
	/** The turn is a review of a known pull request, in the `reviewBugHunt` rollout. */
	readonly hunts: boolean
}): Effect.Effect<TurnModels, E, R> => {
	const { agent, autonomous, settings, tags } = input
	if (agent.model === "triage") {
		const model = resolveTriageModel(settings, tags, autonomous)
		return Effect.succeed({ model, unhunted: model, hunter: Option.none() })
	}
	const reasoning = autonomous && agent.autonomousReasoning === true
	const hunter = input.hunts ? resolveReviewHuntModel(settings, tags) : Option.none()
	return Effect.map(input.picked, (picked) => ({
		model: resolveReviewModel(settings, tags, picked, reasoning, Option.isSome(hunter)),
		unhunted: resolveReviewModel(settings, tags, picked, reasoning),
		hunter,
	}))
}

/** One turn's hunt: runs it once, and from then on says what the turn's runs are given. */
export const makeHuntedTurn = (models: TurnModels) => {
	let hunted = false
	const model = () => (hunted ? models.model : models.unhunted)
	return {
		model,
		/** What `runChatTurn` takes on account of the hunt. */
		runOptions: () => ({ model: model(), ...(hunted ? { bugHunted: true } : undefined) }),
		/** The pass's agent and first message, after the hunt when the turn has one. */
		start: (
			agent: AgentDefinition,
			text: string,
			hunt: Option.Option<Omit<BugHuntInput, "model" | "checker" | "kickoff">>,
		) =>
			Option.match(Option.all({ hunt, hunter: models.hunter }), {
				onNone: () => Effect.succeed({ agent, text }),
				onSome: ({ hunt, hunter }) =>
					withBugHunt(agent, {
						...hunt,
						model: hunter,
						checker: models.model,
						kickoff: text,
					}).pipe(
						Effect.tap((start) =>
							Effect.sync(() => {
								hunted = start.hunted
							}),
						),
						Effect.map(({ agent, text }) => ({ agent, text })),
					),
			}),
	}
}
