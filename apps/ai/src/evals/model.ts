import { Config, Effect, Option, Redacted } from "effect"
import { layerLlm, resolveTriageModel, type LlmSettings } from "@maple/ai-platform/llm"

const EvalEnv = Config.all({
	apiKey: Config.option(Config.NonEmptyString("OPENROUTER_API_KEY")),
	model: Config.option(Config.String("EVAL_MODEL")),
})

/** The environment an eval reads; a malformed value reads as unset, like a missing one. */
const readEvalEnv = () =>
	Effect.runSync(
		EvalEnv.pipe(
			Effect.orElseSucceed(() => ({ apiKey: Option.none<string>(), model: Option.none<string>() })),
		),
	)

/** Evals need an OpenRouter key; without one a suite skips rather than fails. */
export const hasEvalCredentials = (): boolean => Option.isSome(readEvalEnv().apiKey)

/**
 * The model a run evaluates: `EVAL_MODEL`, or the production triage model when unset. Resolved by
 * the same function production uses, so limits and per-model settings match.
 *
 * The clients are built here rather than with `layerLlm` on purpose: that adds Maple's OpenRouter
 * app attribution, and eval spend stays off the product's app page. See `docs/openrouter-tracing.md`.
 */
export const evalModel = () => {
	const env = readEvalEnv()
	const apiKey = Redacted.make(Option.getOrElse(env.apiKey, () => ""))
	const settings: LlmSettings = {
		OPENROUTER_API_KEY: apiKey,
		MAPLE_TRIAGE_MODEL_OPENROUTER: Option.getOrUndefined(env.model),
	}
	// The same stack production builds; the eval's spend rides Maple's page, which is the price of
	// not hand-rolling a client set that drifts from it (the Anthropic client is part of it now).
	return { model: resolveTriageModel(settings), clients: layerLlm(settings) }
}
