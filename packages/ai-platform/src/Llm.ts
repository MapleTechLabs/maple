/**
 * Maple's seam onto Effect AI's providers.
 *
 * Everything Maple-specific about talking to a model lives here, never in a wrapper around the
 * provider packages: client wiring, the Workers AI binding shim, provider/model selection from env,
 * context-window limits, and the mapping from Effect AI's `AiError` onto a Maple domain error.
 *
 * Four provider paths stay live at once and `MAPLE_LLM_PROVIDER` picks between them per deploy:
 * OpenRouter through `@effect/ai-openrouter`, Cloudflare Workers AI through
 * `@effect/ai-openai-compat` pointed at the account's OpenAI-compatible base URL, and `openai` —
 * any other OpenAI-compatible endpoint, through that same client on `OPENAI_BASE_URL`. All three
 * post to `/chat/completions`, which is what lets one shim serve the binding path. `anthropic`
 * speaks Claude's Messages API natively, which a custom endpoint may also be pointed at.
 *
 * `openai` is the bring-your-own-key path: OpenAI itself (`https://api.openai.com/v1`), or
 * Anthropic's documented compatibility endpoint (`https://api.anthropic.com/v1`) with a Claude key
 * and Claude model ids. That endpoint ignores `strict` tool schemas and does not cache prompts.
 */
import { AnthropicClient, AnthropicLanguageModel } from "@effect/ai-anthropic"
import { OpenAiClient, OpenAiEmbeddingModel, OpenAiLanguageModel } from "@effect/ai-openai-compat"
import { OpenRouterClient, OpenRouterLanguageModel } from "@effect/ai-openrouter"
import { MAPLE_NATIVE_SESSION_ID_ATTR, MAPLE_NATIVE_TURN_ID_ATTR } from "@maple/domain/gen-ai"
import { PR_REVIEW_MODELS, type PrReviewModel } from "@maple/domain/http"
import { EU_DEFAULT_OPENROUTER_MODEL } from "@maple/domain/organization-regions"
import { DEFAULT_AUDIT_MODELS, securityAuditModelOption } from "@maple/domain/security-audit"
import { FindingEmbedder, PrReviewEmbeddingError } from "@maple/backend/services/pr-review/FindingEmbedder"
import {
	Config,
	Duration,
	Effect,
	Layer,
	Option,
	Predicate,
	Redacted,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import type * as DecisionModel from "effect/ai/DecisionModel"
import * as LanguageModel from "effect/ai/LanguageModel"
import * as AiModel from "effect/ai/Model"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http"
import {
	type GenAiContent,
	type ModelCallAttempts,
	type ModelCallTelemetry,
	genAiContentFor,
	instrumentLanguageModel,
} from "./genai-spans"
import * as WorkersAiDecisionModel from "./WorkersAiDecisionModel"
import { layerWorkersAi, type WorkersAiBinding } from "./WorkersAiHttpClient"

/** Default triage/chat model on OpenRouter — the provider agents run on by default. */
export const DEFAULT_OPENROUTER_MODEL = "deepseek/deepseek-v4.1-flash-1017:nitro"

/**
 * Default model for pull request reviews and replies. Kept separate from the triage default so the
 * two can move independently; both run on deepseek-v4.1-flash-1017 since 2026-10-19.
 *
 * `:nitro` routes to the fastest provider. Default routing picks the cheapest, which served a
 * 12-call review at ~50 tok/s and took 13 minutes; `:nitro` measured ~190 tok/s at twice the price.
 */
export const DEFAULT_REVIEW_MODEL = "deepseek/deepseek-v4.1-flash-1017:nitro"

/**
 * Default decision model: Cloudflare's Clef, on Workers AI.
 *
 * A decision model answers a bounded question — pick one of these labels, rate this, how likely is
 * that — and returns the whole distribution. It is not a language model and does not replace one:
 * it is what a gate should ask when the answer is a choice rather than prose.
 *
 * `MAPLE_DECISION_MODEL=@cf/cloudflare/clef-flash` swaps in the smaller variant.
 */
export const DEFAULT_DECISION_MODEL = "@cf/cloudflare/clef"

/**
 * OpenRouter app attribution. `HTTP-Referer` is the header that actually creates the app page — a
 * title on its own does nothing — so both are sent together or not at all. One URL for every
 * surface on purpose: a second referer would mint a second app entry and split the rankings.
 */
const OPENROUTER_APP_URL = "https://maple.dev"
const OPENROUTER_APP_TITLE = "Maple"

/**
 * OpenRouter's API, which serves chat, `/embeddings` and the decisions endpoint. The EU instance
 * goes through OpenRouter's in-region endpoint instead: requests are decrypted and served only by
 * providers inside the EU, and a model with no EU provider is a 404 rather than a silent hop to the
 * US. It needs a Business or Enterprise account; the key, body and model ids are unchanged.
 */
const OPENROUTER_API_URLS = {
	us: "https://openrouter.ai/api/v1",
	eu: "https://eu.openrouter.ai/api/v1",
} as const satisfies Record<OpenRouterRegion, string>

/** `us` is OpenRouter's global catalogue, not its US in-region endpoint, which serves fewer models. */
type OpenRouterRegion = "us" | "eu"

const openRouterRegion = (settings: LlmSettings): OpenRouterRegion =>
	readLowerString(settings, "MAPLE_REGION") === "eu" ? "eu" : "us"

export const openRouterApiUrl = (settings: LlmSettings): string =>
	OPENROUTER_API_URLS[openRouterRegion(settings)]

/** Reviews run on the EU chat default too; see {@link EU_DEFAULT_OPENROUTER_MODEL}. */
const EU_DEFAULT_REVIEW_MODEL = EU_DEFAULT_OPENROUTER_MODEL

/**
 * Default embedding model for the review's feedback filter. Changing it starts the filter from an
 * empty history: stored vectors are only compared with vectors from the same model.
 */
export const DEFAULT_EMBEDDING_MODEL = "openai/text-embedding-3-small"

/** The same model as a direct endpoint spells it, for an `openai` deployment. */
export const DEFAULT_OPENAI_EMBEDDING_MODEL = "text-embedding-3-small"

/**
 * Where a model call came from and what it is running for.
 *
 * OpenRouter surfaces three of these in different places: `user` shows up on the activity page and
 * in usage exports, `session_id` groups a conversation (and makes OpenRouter route the whole session
 * to one provider, so prompt caches actually hit), and `trace` is forwarded to any configured
 * Broadcast destination.
 *
 * The session, turn and workflow also go on Maple's own model-call span, on either provider — see
 * {@link instrumentedModel}. One set of tags feeds both, so a call and its Broadcast twin cannot
 * be filed under different sessions.
 */
export interface LlmCallTags {
	/** `bot` is the chat-platform bot, which shares the engine and the Durable Object with `chat`. */
	readonly surface: "chat" | "bot"
	readonly orgId: string
	/** Groups one conversation or investigation. OpenRouter caps this at 256 characters. */
	readonly sessionId?: string
	/** One turn (a chat message, an investigation pass) inside the session. */
	readonly turnId?: string
	/** The workflow the call runs inside (`gen_ai.workflow.name`); attended chat has none. */
	readonly workflowName?: string
}

/**
 * Default triage/chat model on Workers AI. Carried over unchanged from the chat backend that
 * preceded this one, so a backend swap never silently changes the model at the same time.
 */
export const DEFAULT_WORKERS_AI_MODEL = "@cf/moonshotai/kimi-k2.6"

/**
 * Default triage/chat model for an `openai` deployment. A direct endpoint takes bare model ids,
 * where OpenRouter prefixes the vendor, which is why this table is separate.
 */
export const DEFAULT_OPENAI_MODEL = "gpt-5.6-luna"

/** OpenAI's endpoint. Point `OPENAI_BASE_URL` elsewhere for vLLM, LiteLLM, Ollama or a gateway. */
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"

/**
 * Default model and endpoint for an `anthropic` deployment: Claude's Messages API at Anthropic, or a
 * custom endpoint that speaks the same shape.
 */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5"

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com"

/**
 * The provider paths agents can run on. All stay wired at all times — flipping between them is one
 * env var and no code change, because `layerLlm` builds the same stack either way.
 */
export type LlmProvider = "openrouter" | "workers-ai" | "openai" | "anthropic"

export const DEFAULT_LLM_PROVIDER: LlmProvider = "openrouter"

/**
 * `gen_ai.provider.name` for a provider path. Cloudflare has no well-known value in the convention,
 * so it takes the convention's `vendor.product` shape (`aws.bedrock`, `gcp.vertex_ai`).
 */
export const genAiProviderName = (provider: LlmProvider): string => GEN_AI_PROVIDER_NAMES[provider]

const GEN_AI_PROVIDER_NAMES = {
	openrouter: "openrouter",
	"workers-ai": "cloudflare.workers_ai",
	openai: "openai",
	anthropic: "anthropic",
} as const satisfies Record<LlmProvider, string>

/**
 * Workers AI has no per-request API key when reached through the gateway binding, but the client still
 * wants an account id for its base URL and a token for the `Authorization` header. Both are inert
 * once `layerWorkersAi` intercepts the request — the binding authenticates itself.
 */
const BINDING_PLACEHOLDER = "workers-ai-binding"

/** A trimmed, non-blank value, or `undefined`; a malformed one falls back like an unset one. */
const optionalTrimmed = (key: string): Config.Config<string | undefined> =>
	Config.option(Config.String(key)).pipe(
		Config.map((value) =>
			Option.getOrUndefined(
				Option.filter(
					Option.map(value, (raw) => Str.trim(raw)),
					(trimmed) => trimmed !== "",
				),
			),
		),
		Config.orElse(() => Config.succeed(undefined)),
	)

const optionalSecret = (key: string): Config.Config<Redacted.Redacted | undefined> =>
	optionalTrimmed(key).pipe(Config.map((value) => (value === undefined ? undefined : Redacted.make(value))))

/** The deployment's LLM configuration from Effect `Config`, keyed by the variable each field reads. */
export const llmSettingsConfig = Config.all({
	CLOUDFLARE_ACCOUNT_ID: optionalTrimmed("CLOUDFLARE_ACCOUNT_ID"),
	CLOUDFLARE_API_KEY: optionalSecret("CLOUDFLARE_API_KEY"),
	MAPLE_LLM_PROVIDER: optionalTrimmed("MAPLE_LLM_PROVIDER"),
	/** The instance this Worker runs in. `eu` sends every OpenRouter call to its EU endpoint. */
	MAPLE_REGION: optionalTrimmed("MAPLE_REGION"),
	MAPLE_TRIAGE_MODEL_OPENROUTER: optionalTrimmed("MAPLE_TRIAGE_MODEL_OPENROUTER"),
	MAPLE_TRIAGE_MODEL_WORKERS_AI: optionalTrimmed("MAPLE_TRIAGE_MODEL_WORKERS_AI"),
	MAPLE_TRIAGE_MODEL_OPENAI: optionalTrimmed("MAPLE_TRIAGE_MODEL_OPENAI"),
	MAPLE_TRIAGE_MODEL_ANTHROPIC: optionalTrimmed("MAPLE_TRIAGE_MODEL_ANTHROPIC"),
	/** OpenRouter model id for pull request reviews and replies, overriding {@link DEFAULT_REVIEW_MODEL}. */
	MAPLE_REVIEW_MODEL_OPENROUTER: optionalTrimmed("MAPLE_REVIEW_MODEL_OPENROUTER"),
	/** Comma-separated OpenRouter provider slugs every call tries first, e.g. `morph` for a BYOK key. */
	MAPLE_OPENROUTER_PROVIDER_ORDER: optionalTrimmed("MAPLE_OPENROUTER_PROVIDER_ORDER"),
	/** OpenRouter model for security-audit discovery (reconnaissance, hunters, critics). */
	MAPLE_AUDIT_DISCOVERY_MODEL_OPENROUTER: optionalTrimmed("MAPLE_AUDIT_DISCOVERY_MODEL_OPENROUTER"),
	/** OpenRouter model for security-audit validation; a different model from discovery by design. */
	MAPLE_AUDIT_VALIDATION_MODEL_OPENROUTER: optionalTrimmed("MAPLE_AUDIT_VALIDATION_MODEL_OPENROUTER"),
	OPENROUTER_API_KEY: optionalSecret("OPENROUTER_API_KEY"),
	/** The `openai` provider: its key and the endpoint that key belongs to. */
	OPENAI_API_KEY: optionalSecret("OPENAI_API_KEY"),
	OPENAI_BASE_URL: optionalTrimmed("OPENAI_BASE_URL"),
	/** The `anthropic` provider, and any endpoint that speaks the Messages API. */
	ANTHROPIC_API_KEY: optionalSecret("ANTHROPIC_API_KEY"),
	ANTHROPIC_BASE_URL: optionalTrimmed("ANTHROPIC_BASE_URL"),
	/** Decision model id, overriding {@link DEFAULT_DECISION_MODEL}. */
	MAPLE_DECISION_MODEL: optionalTrimmed("MAPLE_DECISION_MODEL"),
	/** Maple's own org: the only one whose model and tool spans carry the conversation. */
	MAPLE_INTERNAL_ORG_ID: optionalTrimmed("MAPLE_INTERNAL_ORG_ID"),
})

/** The deployment's LLM configuration; any key may be absent, and then its default applies. */
export type LlmSettings = Partial<Config.Success<typeof llmSettingsConfig>>

/** Every key falls back on its own, so loading never fails: an unreadable value means the default. */
export const loadLlmSettings: Effect.Effect<LlmSettings> = Effect.orElseSucceed(llmSettingsConfig, () => ({}))

/**
 * How hard the model should think before answering.
 *
 * The other dial. Maple tiers spend by swapping model *ids*, but on a frontier model the reasoning
 * budget moves cost and latency at least as much, without changing whose judgement you get.
 *
 * No effort omits the field entirely rather than sending a zero budget: a model that does not
 * support reasoning must see no `reasoning` key at all.
 */
export type ReasoningEffort = "low" | "medium" | "high"

/**
 * Context windows for the models Maple configures.
 *
 * Providers do not report their context window, and Maple needs it to know when a transcript is
 * approaching the wall, so it is kept here in a side table keyed by model name.
 *
 * Conservative on purpose. A limit set too low compacts early, which costs a summarization call; a
 * limit set too high overflows, which costs the whole turn. When in doubt, go low.
 */
const MODEL_LIMITS: Record<string, { readonly context: number; readonly output: number }> = {
	"openai/gpt-5.6-luna": { context: 1_050_000, output: 128_000 },
	// Verified against OpenRouter's catalogue: context_length 1_310_720, max_completion_tokens
	// 131_072. Held a notch under, same conservative margin as the other rows.
	"z-ai/glm-5.3-flash:nitro": { context: 1_000_000, output: 128_000 },
	// OpenRouter's catalogue: context_length 1_048_576, max_completion_tokens 131_072.
	"deepseek/deepseek-v4.1-flash": { context: 1_000_000, output: 128_000 },
	"deepseek/deepseek-v4.1-flash:nitro": { context: 1_000_000, output: 128_000 },
	// OpenRouter's catalogue: context_length 1_048_576, max_completion_tokens 393_216.
	"deepseek/deepseek-v4.1-flash-1017:nitro": { context: 1_000_000, output: 128_000 },
	// OpenRouter's catalogue: context_length 1_048_576, max_completion_tokens 131_072.
	"xiaomi/mimo-v2.6-pro": { context: 1_000_000, output: 128_000 },
	// The EU default. OpenRouter's EU catalogue: context_length 1_050_000, max_completion_tokens 128_000.
	"openai/gpt-6-luna": { context: 1_000_000, output: 128_000 },
	// OpenRouter's catalogue (US and EU): context_length 1_050_000, max_completion_tokens 128_000.
	"openai/gpt-6.1-sol": { context: 1_000_000, output: 128_000 },
	// OpenRouter's catalogue (US and EU): context_length 1_050_000, max_completion_tokens 128_000.
	"openai/gpt-6.2-sol": { context: 1_000_000, output: 128_000 },
	// OpenRouter's catalogue (US and EU): context_length 1_000_000, max_completion_tokens 128_000.
	"anthropic/claude-sonnet-5.5": { context: 950_000, output: 128_000 },
	// OpenRouter's catalogue (US and EU): context_length 1_000_000, max_completion_tokens 128_000.
	"anthropic/claude-haiku-5.5": { context: 950_000, output: 128_000 },
	// OpenRouter's catalogue (US and EU): context_length 1_000_000, max_completion_tokens 128_000.
	"anthropic/claude-opus-5.5": { context: 950_000, output: 128_000 },
	// OpenRouter's US catalogue: context_length 1_048_576, max_completion_tokens 943_718. Not in the EU one.
	"meta/muse-ember-1.1:free": { context: 1_000_000, output: 128_000 },
	// Bare ids, as a direct endpoint spells them: OpenAI's own API, or Claude through Anthropic's
	// compatibility endpoint. Same windows as their OpenRouter twins.
	"gpt-5.6-luna": { context: 1_000_000, output: 128_000 },
	"claude-sonnet-5-5": { context: 950_000, output: 128_000 },
	"claude-haiku-5-5": { context: 950_000, output: 128_000 },
	"claude-opus-5-5": { context: 950_000, output: 128_000 },
	// Moonshot's own kimi-k2.6 is 262_144, but Cloudflare does not publish the window its Workers AI
	// deployment actually serves. Held at the conservative default until someone measures it.
	"@cf/moonshotai/kimi-k2.6": { context: 128_000, output: 8_000 },
} satisfies Record<string, { readonly context: number; readonly output: number }>

/** For a model not in the table at all. Low enough that an unknown model compacts rather than fails. */
const DEFAULT_MODEL_LIMITS = { context: 128_000, output: 8_000 } as const

/** The plain-string fields of {@link LlmSettings}; the secrets are read where they are used. */
type StringKey = {
	[K in keyof LlmSettings]-?: NonNullable<LlmSettings[K]> extends string ? K : never
}[keyof LlmSettings]

const readString = (settings: LlmSettings, key: StringKey): string | undefined => {
	const value = settings[key]
	return value !== undefined && Str.trim(value) !== "" ? Str.trim(value) : undefined
}

const readLowerString = (settings: LlmSettings, key: StringKey): string | undefined => {
	const value = readString(settings, key)
	return value === undefined ? undefined : Str.toLowerCase(value)
}

const readSecret = (
	settings: LlmSettings,
	key: "OPENROUTER_API_KEY" | "CLOUDFLARE_API_KEY" | "OPENAI_API_KEY" | "ANTHROPIC_API_KEY",
): Redacted.Redacted | undefined => {
	const value = settings[key]
	return value !== undefined && Str.trim(Redacted.value(value)) !== "" ? value : undefined
}

/** The client services a resolved model needs. `layerLlm` provides both, so either branch runs. */
export type LlmClients =
	| OpenRouterClient.OpenRouterClient
	| OpenAiClient.OpenAiClient
	| AnthropicClient.AnthropicClient

type ModelServices = LanguageModel.LanguageModel | AiModel.ProviderName | AiModel.ModelName

/**
 * A model Maple resolved, with the facts callers need alongside it.
 *
 * `layer` is the native model Layer, and it is meant to be bound to an agent definition with
 * `Agent.withModel` rather than provided around a run: the engine then builds it fresh per model
 * call and leaves its client in the run's requirements, where `layerLlm` answers it.
 *
 * Typed as a `Layer` rather than as an `AiModel.Model` on purpose. `Model` is invariant in its
 * requirements, so a model needing one client is not assignable to a model needing either; `Layer`
 * is covariant there, which is what lets both provider branches share one field.
 */
export interface ResolvedModel {
	readonly provider: LlmProvider
	/** The provider's own model id, as sent on the wire. */
	readonly name: string
	readonly layer: Layer.Layer<ModelServices, never, LlmClients>
	readonly limits: { readonly context: number; readonly output: number }
	/** The tags the model was resolved with, so a caller can stamp its own span to match. */
	readonly tags?: LlmCallTags
	/** Whether this run's model and tool spans carry the conversation; see `GenAiContent`. */
	readonly content: GenAiContent
	/** Sent as OpenRouter's `models` list after `name`, tried when `name` errors or is rate limited. */
	readonly fallback?: string | undefined
}

const limitsFor = (name: string): { readonly context: number; readonly output: number } =>
	MODEL_LIMITS[name] ?? DEFAULT_MODEL_LIMITS

/**
 * Which provider agents run on. Model overrides are deliberately provider-scoped: a model id is
 * only meaningful to one provider, so a single shared `MAPLE_TRIAGE_MODEL` would send `@cf/…` to
 * OpenRouter the moment someone flipped the switch.
 */
const LLM_PROVIDERS = [
	"openrouter",
	"workers-ai",
	"openai",
	"anthropic",
] as const satisfies ReadonlyArray<LlmProvider>

export const resolveLlmProvider = (settings: LlmSettings): LlmProvider => {
	const configured = readLowerString(settings, "MAPLE_LLM_PROVIDER")
	return Option.getOrElse(
		Arr.findFirst(LLM_PROVIDERS, (provider) => provider === configured),
		() => DEFAULT_LLM_PROVIDER,
	)
}

/**
 * Per-request body fields for the OpenRouter branch.
 *
 * `reasoning`, `user`, `session_id` and `trace` are all first-class fields on OpenRouter's chat
 * request, so they ride as model config rather than as a hand-built body. `usage` is the one
 * exception, spliced per call by {@link withPerCallFields} together with the span ids.
 *
 * `cache_control` puts the cache breakpoint on the request's last block, so an agent loop reuses its
 * whole history. Models with explicit caching otherwise cached only the system prompt and tools.
 * {@link withStableCacheBreakpoint} moves it when that last block is the engine's run-status line.
 */
const openRouterConfig = (effort: ReasoningEffort | undefined, tags: LlmCallTags | undefined) => ({
	cache_control: { type: "ephemeral" as const },
	...(effort === undefined ? undefined : { reasoning: { effort } }),
	...(tags === undefined
		? undefined
		: {
				user: tags.orgId,
				...(tags.sessionId === undefined ? undefined : { session_id: sessionIdOf(tags.sessionId) }),
				trace: { trace_name: tags.surface },
			}),
})

/** The session as OpenRouter accepts it. The span carries the same value, so the two never diverge. */
const sessionIdOf = (sessionId: string): string => Str.slice(0, 256)(sessionId)

/**
 * The agent-session identity as span attributes: the session, the turn and the workflow.
 *
 * The ingest gateway files a GenAI span under a session only when the span carries
 * `maple_ai.session.id` (its `maple` vendor), and takes the key alone as proof of an agent span.
 * So it goes on exactly two spans: every model-call span the model opens (see
 * {@link instrumentedModel}) and the span that roots the turn — a pass, in a workflow — which the
 * session view partitions turns by, walking each span up to its nearest tagged ancestor. Nothing
 * wider: an `Effect.annotateSpans` over the run would file every HTTP and database span as one.
 * Empty without a session.
 */
export const agentSessionSpanAttributes = (
	tags: LlmCallTags | undefined,
): Readonly<Record<string, string>> => {
	const sessionId = tags?.sessionId === undefined ? undefined : sessionIdOf(tags.sessionId)
	if (tags === undefined || sessionId === undefined) return {}
	return {
		[MAPLE_NATIVE_SESSION_ID_ATTR]: sessionId,
		...(tags.turnId === undefined ? undefined : { [MAPLE_NATIVE_TURN_ID_ATTR]: tags.turnId }),
		...(tags.workflowName === undefined ? undefined : { "gen_ai.workflow.name": tags.workflowName }),
	}
}

/**
 * A provider's language model, with every model-call span carrying the full Gen-AI content.
 *
 * Effect AI's own span carries the model, the response id and two token totals. The rest — messages,
 * system instructions, cache and reasoning tokens, cost, time to first chunk — and the agent-session
 * identity are written by `./genai-spans.ts`. The session key matters most: without it every trace
 * became a session of its own (`trace:<TraceId>`), one per chat turn and one per investigation pass.
 * The session list reads a trace's session off any one of its spans, so the model-call span is enough
 * to file the tool and engine spans around it too.
 *
 * Built with `AiModel.make` exactly as the providers' own `model()` constructors are, so the only
 * difference is the wrapped service.
 *
 * The provider string passed to `AiModel.make` does not matter, on either path. It only fills
 * `AiModel.ProviderName`, which nothing in Maple reads; effect-agent only copies it into usage
 * summaries Maple never looks at. Span `gen_ai.provider.name` comes from `telemetry.providerName`.
 */
const instrumentedModel = <R>(
	name: string,
	make: Effect.Effect<LanguageModel.LanguageModel, never, R>,
	telemetry: ModelCallTelemetry,
	options: Parameters<typeof instrumentLanguageModel>[2] = {},
): Layer.Layer<ModelServices, never, R> =>
	AiModel.make(
		"openrouter",
		name,
		Layer.effect(LanguageModel.LanguageModel, instrumentLanguageModel(make, telemetry, options)),
	)

/**
 * Output tokens one agent model call may produce, reasoning included. Far below the models' 128k so
 * a runaway generation ends in minutes; room for a large `submit_review` after high-effort reasoning.
 */
export const MODEL_CALL_OUTPUT_TOKENS = 32_000

/**
 * How long an unattended model call streams before it is cut and asked again at low reasoning
 * effort, inside the same `MODEL_CALL_TIMEOUT`. The p95 call is far below it; the 190-231s calls
 * that ran investigations and review workers out of time (2026-10-15) were reasoning, not stalls.
 */
export const MODEL_ATTEMPT_CAP = Duration.seconds(90)

/**
 * The cap for a pull request review's calls. A review asks for {@link reviewReasoningEffort}, and
 * its hardest calls are the ones worth the wait: cut at 90s they were redone at low effort. Still
 * leaves the low retry two minutes of `MODEL_CALL_TIMEOUT`.
 */
export const REVIEW_ATTEMPT_CAP = Duration.seconds(120)

/**
 * How hard an unattended review reasons on each model an organization can pick. Keyed by the
 * pickable ids, so a model added to `PR_REVIEW_MODELS` does not compile until it has one.
 *
 * Flash and small models reason at high, where the extra thinking is cheap and they need it.
 * Frontier models stop at medium: their high effort is slow and costly for little more recall.
 */
const REVIEW_REASONING_EFFORTS = {
	"deepseek/deepseek-v4.1-flash-1017:nitro": "high",
	"z-ai/glm-5.3-flash:nitro": "high",
	// Its long reasoning ran investigations out of time (#1489).
	"xiaomi/mimo-v2.6-pro": "medium",
	"openai/gpt-5.6-luna": "high",
	"openai/gpt-6-luna": "high",
	"openai/gpt-6.1-sol": "medium",
	"openai/gpt-6.2-sol": "medium",
	"anthropic/claude-sonnet-5.5": "medium",
	"meta/muse-ember-1.1:free": "high",
	"anthropic/claude-haiku-5.5": "high",
} as const satisfies { readonly [M in PrReviewModel]: ReasoningEffort }

/** A deployment override outside the pickable list reasons at medium. */
const DEFAULT_REVIEW_REASONING_EFFORT: ReasoningEffort = "medium"

/** The reasoning effort a review pass sends for this model id. */
export const reviewReasoningEffort = (model: string): ReasoningEffort =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(PR_REVIEW_MODELS, (pickable) => pickable.id === model),
			(pickable) => REVIEW_REASONING_EFFORTS[pickable.id],
		),
		() => DEFAULT_REVIEW_REASONING_EFFORT,
	)

/** The retry of a call cut at its cap: the same request, reasoning less. */
const openRouterAttempts = (cap: Duration.Duration): ModelCallAttempts => ({
	cap,
	// A request field a model does not support is dropped by OpenRouter, not refused.
	retry: (stream) =>
		stream.pipe(
			Stream.provideService(OpenRouterLanguageModel.Config, {
				reasoning: { effort: "low" },
			}),
		),
	retryReasoningLevel: "low",
})

/**
 * The providers OpenRouter tries first, from `MAPLE_OPENROUTER_PROVIDER_ORDER`. A BYOK key is used
 * only when routing lands on its provider, and `:nitro` picks the fastest of every provider. Naming
 * the provider here sends calls to it first. Fallbacks stay on, so a model the provider does not
 * serve, or an outage, still reaches another provider.
 */
const openRouterProviderOrder = (settings: LlmSettings): ReadonlyArray<string> | undefined => {
	const order = Arr.filter(
		Arr.map(Str.split(readLowerString(settings, "MAPLE_OPENROUTER_PROVIDER_ORDER") ?? "", ","), Str.trim),
		Str.isNonEmpty,
	)
	return Arr.isArrayNonEmpty(order) ? order : undefined
}

/**
 * OpenRouter's per-request provider preferences: every request skips endpoints that may train on or
 * keep prompts for training (`data_collection: "deny"`); an `order` still keeps fallbacks on.
 */
export const openRouterDataPolicy = (order: ReadonlyArray<string> | undefined) => ({
	data_collection: "deny" as const,
	...(order === undefined ? undefined : { order, allow_fallbacks: true }),
})

/** Whether a run for these tags records its conversation on its spans: only Maple's own org does. */
const genAiContentOf = (settings: LlmSettings, tags: LlmCallTags | undefined): GenAiContent =>
	genAiContentFor(tags?.orgId, readString(settings, "MAPLE_INTERNAL_ORG_ID"))

interface OpenRouterModelOptions {
	/** Providers to try first; without any, OpenRouter routes on the model id alone. */
	readonly providerOrder?: ReadonlyArray<string> | undefined
	/** How hard the model reasons; without one the request carries no `reasoning` field. */
	readonly effort?: ReasoningEffort
	/** Nobody watches the run stream, so its deltas are joined and long calls retried. */
	readonly unattended: boolean
	/** How long an unattended call streams before its low-effort retry; {@link MODEL_ATTEMPT_CAP} by default. */
	readonly attemptCap?: Duration.Duration
	readonly content: GenAiContent
	readonly fallback?: string | undefined
}

const openRouterModel = (
	name: string,
	tags: LlmCallTags | undefined,
	options: OpenRouterModelOptions,
): ResolvedModel => {
	const { effort, unattended, attemptCap = MODEL_ATTEMPT_CAP, providerOrder, content, fallback } = options
	// Either model may serve any call, so the run plans for the smaller of the two.
	const limits =
		fallback === undefined
			? limitsFor(name)
			: {
					context: Math.min(limitsFor(name).context, limitsFor(fallback).context),
					output: Math.min(limitsFor(name).output, limitsFor(fallback).output),
				}
	const maxTokens = Math.min(limits.output, MODEL_CALL_OUTPUT_TOKENS)
	return {
		provider: "openrouter",
		name,
		layer: instrumentedModel(
			name,
			OpenRouterLanguageModel.make({
				model: name,
				config: {
					...openRouterConfig(effort, tags),
					max_tokens: maxTokens,
					provider: openRouterDataPolicy(providerOrder),
					...(fallback === undefined ? undefined : { models: [name, fallback] }),
				},
			}),
			{
				providerName: genAiProviderName("openrouter"),
				...(effort === undefined ? undefined : { reasoningLevel: effort }),
				sessionAttributes: agentSessionSpanAttributes(tags),
				content,
			},
			unattended
				? { coalesceDeltas: true, attempts: openRouterAttempts(attemptCap) }
				: { coalesceDeltas: false },
		),
		limits,
		...(tags === undefined ? undefined : { tags }),
		content,
		...(fallback === undefined ? undefined : { fallback }),
	}
}

/**
 * The model OpenRouter retries a review call on when the pick errors, is rate limited or is down.
 * Keyed by the pickable ids, so a new model does not compile without one. An EU-served model falls
 * back to another EU-served one: the EU endpoint has no other.
 */
const REVIEW_MODEL_FALLBACKS = {
	"deepseek/deepseek-v4.1-flash-1017:nitro": "z-ai/glm-5.3-flash:nitro",
	"z-ai/glm-5.3-flash:nitro": "deepseek/deepseek-v4.1-flash-1017:nitro",
	"xiaomi/mimo-v2.6-pro": "deepseek/deepseek-v4.1-flash-1017:nitro",
	"openai/gpt-5.6-luna": "deepseek/deepseek-v4.1-flash-1017:nitro",
	"openai/gpt-6-luna": "anthropic/claude-haiku-5.5",
	"openai/gpt-6.1-sol": "anthropic/claude-sonnet-5.5",
	"openai/gpt-6.2-sol": "anthropic/claude-sonnet-5.5",
	"anthropic/claude-sonnet-5.5": "openai/gpt-6.2-sol",
	"anthropic/claude-haiku-5.5": "openai/gpt-6-luna",
	// The free route rate-limits under a few concurrent reviews (benchmark, 2026-12-09).
	"meta/muse-ember-1.1:free": "deepseek/deepseek-v4.1-flash-1017:nitro",
} as const satisfies { readonly [M in PrReviewModel]: Exclude<PrReviewModel, M> }

/** The fallback for a pickable review model; none for a deployment override outside the list. */
export const reviewModelFallback = (model: string): PrReviewModel | undefined =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(PR_REVIEW_MODELS, (pickable) => pickable.id === model),
			(pickable) => REVIEW_MODEL_FALLBACKS[pickable.id],
		),
	)

/** A deployment override outside the pickable list reasons at medium. */
const servedReviewFallback = (settings: LlmSettings, model: string): string | undefined => {
	const fallback = reviewModelFallback(model)
	return fallback === undefined || Option.isNone(servedReviewModel(settings, Option.some(fallback)))
		? undefined
		: fallback
}


const openAiCompatModel = (
	provider: "workers-ai" | "openai",
	name: string,
	tags: LlmCallTags | undefined,
	content: GenAiContent,
): ResolvedModel => ({
	provider,
	name,
	layer: instrumentedModel(name, OpenAiLanguageModel.make({ model: name }), {
		providerName: genAiProviderName(provider),
		sessionAttributes: agentSessionSpanAttributes(tags),
		content,
	}),
	limits: limitsFor(name),
	...(tags === undefined ? undefined : { tags }),
	content,
})

/** A model on Claude's Messages API: native, so prompt caching and strict tool schemas work. */
const anthropicModel = (
	name: string,
	tags: LlmCallTags | undefined,
	content: GenAiContent,
): ResolvedModel => {
	const limits = limitsFor(name)
	return {
		provider: "anthropic",
		name,
		layer: instrumentedModel(
			name,
			AnthropicLanguageModel.make({
				model: name,
				config: {
					max_tokens: Math.min(limits.output, MODEL_CALL_OUTPUT_TOKENS),
					cache_control: { type: "ephemeral" },
				},
			}),
			{
				providerName: genAiProviderName("anthropic"),
				sessionAttributes: agentSessionSpanAttributes(tags),
				content,
			},
		),
		limits,
		...(tags === undefined ? undefined : { tags }),
		content,
	}
}

/** One branch per provider, so a resolver never builds the layers it will not use. */
const byProvider = <A>(provider: LlmProvider, branches: Record<LlmProvider, () => A>): A =>
	branches[provider]()

/**
 * The model the triage/chat agents run on.
 *
 * Attribution headers ride on every OpenRouter call regardless; the per-call tags become
 * request-body defaults, so every call made with the returned model carries them. The other
 * providers send none of them — they are OpenRouter's fields and mean nothing elsewhere — but every
 * branch stamps the session onto its model-call spans.
 */
export const resolveTriageModel = (
	settings: LlmSettings,
	tags?: LlmCallTags,
	/** An autonomous pass: nobody watches its stream, so its calls are joined and capped. */
	unattended = false,
): ResolvedModel => {
	const provider = resolveLlmProvider(settings)
	// Native Messages API: prompt caching and tool schemas honoured, which the compat shim drops.
	if (provider === "anthropic")
		return anthropicModel(
			readString(settings, "MAPLE_TRIAGE_MODEL_ANTHROPIC") ?? DEFAULT_ANTHROPIC_MODEL,
			tags,
			genAiContentOf(settings, tags),
		)
	// One client, two endpoints: Workers AI through the binding shim, or `OPENAI_BASE_URL`.
	if (provider === "workers-ai" || provider === "openai")
		return openAiCompatModel(
			provider,
			(provider === "openai"
				? readString(settings, "MAPLE_TRIAGE_MODEL_OPENAI")
				: readString(settings, "MAPLE_TRIAGE_MODEL_WORKERS_AI")) ??
				(provider === "openai" ? DEFAULT_OPENAI_MODEL : DEFAULT_WORKERS_AI_MODEL),
			tags,
			genAiContentOf(settings, tags),
		)
	return openRouterModel(
				readString(settings, "MAPLE_TRIAGE_MODEL_OPENROUTER") ??
					(openRouterRegion(settings) === "eu"
						? EU_DEFAULT_OPENROUTER_MODEL
						: DEFAULT_OPENROUTER_MODEL),
				tags,
				// No effort. This resolver serves chat, AI triage *and* the validator, so a number
				// picked here would retune three stages with different shapes at once.
				{
					unattended,
					providerOrder: openRouterProviderOrder(settings),
					content: genAiContentOf(settings, tags),
				},
			)

}

/** The organization's pick, when this region serves it: the EU endpoint 404s a model it lacks. */
const servedReviewModel = (
	settings: LlmSettings,
	chosen: Option.Option<PrReviewModel>,
): Option.Option<string> =>
	chosen.pipe(
		Option.flatMap((id) => Arr.findFirst(PR_REVIEW_MODELS, (model) => model.id === id)),
		Option.filter((model) => openRouterRegion(settings) !== "eu" || model.eu),
		Option.map((model) => model.id),
	)

/**
 * The model pull request reviews and replies run on: the organization's pick, then the deployment's
 * override, then the region default. OpenRouter only: the id is an OpenRouter id, so a Workers AI
 * deployment reviews on its triage model rather than sending it one.
 *
 * `reasoning` marks the review pass: it sends the model's own {@link reviewReasoningEffort} and gets
 * the longer {@link REVIEW_ATTEMPT_CAP}. Replies and the cancellation read send none and keep their
 * latency.
 */
export const resolveReviewModel = (
	settings: LlmSettings,
	tags?: LlmCallTags,
	chosen: Option.Option<PrReviewModel> = Option.none(),
	reasoning = false,
): ResolvedModel => {
	// The review ids are OpenRouter ids, so any other provider reviews on its own triage model.
	if (resolveLlmProvider(settings) !== "openrouter") return resolveTriageModel(settings, tags, true)
	const name = Option.getOrElse(
		servedReviewModel(settings, chosen),
		() =>
			readString(settings, "MAPLE_REVIEW_MODEL_OPENROUTER") ??
			(openRouterRegion(settings) === "eu" ? EU_DEFAULT_REVIEW_MODEL : DEFAULT_REVIEW_MODEL),
	)
	return openRouterModel(name, tags, {
		fallback: servedReviewFallback(settings, name),
		...(reasoning ? { effort: reviewReasoningEffort(name), attemptCap: REVIEW_ATTEMPT_CAP } : undefined),
		unattended: true,
		providerOrder: openRouterProviderOrder(settings),
		content: genAiContentOf(settings, tags),
	})
}

/**
 * The model a plan cancellation's second read runs on: the review model. One structured answer over
 * a large JSON input, like a review: on 16 real cancellations the review default answered in 14 s
 * (median, 43 s at most), where the production triage model took 46 s (520 s at most).
 */
export const resolveCancellationModel = (settings: LlmSettings): ResolvedModel => resolveReviewModel(settings)

export { DEFAULT_AUDIT_MODELS }

export type SecurityAuditStage = "discovery" | "validation"

/**
 * The OpenRouter id a security-audit stage runs on: the org's or target's pick when the catalogue
 * lists it, this region serves it and (for validation) it verifies; then the deployment's override;
 * then the region default.
 */
export const securityAuditModelId = (
	settings: LlmSettings,
	stage: SecurityAuditStage,
	chosen: string | null = null,
): string => {
	const region = openRouterRegion(settings)
	const option = chosen === null ? undefined : securityAuditModelOption(chosen)
	if (
		option !== undefined &&
		(region !== "eu" || option.eu) &&
		(stage === "discovery" || option.verifies)
	) {
		return option.id
	}
	return (
		readString(
			settings,
			stage === "discovery"
				? "MAPLE_AUDIT_DISCOVERY_MODEL_OPENROUTER"
				: "MAPLE_AUDIT_VALIDATION_MODEL_OPENROUTER",
		) ?? DEFAULT_AUDIT_MODELS[region][stage]
	)
}

/**
 * Both stages' models for a run. A region fallback can land both picks on one model (an EU org that
 * hunts on DeepSeek and verifies on Claude Haiku hunts on Haiku there); then the hunter falls back
 * to the region's other default, so verification never shares the hunter's blind spots.
 */
export const securityAuditModelIds = (
	settings: LlmSettings,
	chosen: Readonly<{ discovery: string | null; validation: string | null }>,
): Readonly<{ discovery: string; validation: string }> => {
	const validation = securityAuditModelId(settings, "validation", chosen.validation)
	const discovery = securityAuditModelId(settings, "discovery", chosen.discovery)
	if (discovery !== validation) return { discovery, validation }
	const region = DEFAULT_AUDIT_MODELS[openRouterRegion(settings)]
	return {
		discovery: region.discovery !== validation ? region.discovery : region.validation,
		validation,
	}
}

/**
 * The model a discovery agent retries on when the run's hunting pick fails it, as OpenAI models do
 * when their cybersecurity filter refuses hunter prompts: the deployment's own hunter, never the
 * verifier. Undefined when the run already hunts on it, or on any provider that is not OpenRouter.
 */
export const resolveSecurityAuditDiscoveryFallback = (
	settings: LlmSettings,
	chosen: Readonly<{ discovery: string | null; validation: string | null }>,
	tags?: LlmCallTags,
): ResolvedModel | undefined => {
	if (resolveLlmProvider(settings) !== "openrouter") return undefined
	const hunting = securityAuditModelId(settings, "discovery", chosen.discovery)
	const fallback = securityAuditModelIds(settings, {
		discovery: null,
		validation: chosen.validation,
	}).discovery
	return fallback === hunting
		? undefined
		: openRouterModel(fallback, tags, {
				effort: "high",
				unattended: true,
				providerOrder: openRouterProviderOrder(settings),
				content: genAiContentOf(settings, tags),
			})
}

/**
 * A security-audit stage's model. Unattended like a review: deltas coalesce and long calls retry.
 * On any provider that is not OpenRouter both stages fall back to the triage model.
 */
export const resolveSecurityAuditModel = (
	settings: LlmSettings,
	stage: SecurityAuditStage,
	tags?: LlmCallTags,
	chosen: string | null = null,
): ResolvedModel =>
	resolveLlmProvider(settings) === "openrouter"
		? openRouterModel(securityAuditModelId(settings, stage, chosen), tags, {
				effort: "high",
				unattended: true,
				providerOrder: openRouterProviderOrder(settings),
				content: genAiContentOf(settings, tags),
			})
		: resolveTriageModel(settings, tags, true)

/**
 * Splice the per-call fields into every outgoing OpenRouter chat request.
 *
 * `usage: { include: true }` is the one field Maple needs that OpenRouter's generated request
 * schema does not declare, and a closed `Schema.Struct` drops what it does not know. Without it the
 * response carries no `cost`, and `gen_ai.usage.cost` is the only way Maple ever reports spend: the
 * provider's own bill, never a price table.
 *
 * `trace.trace_id` / `trace.parent_span_id` are the current span's W3C ids. OpenRouter's Broadcast
 * exporter uses them verbatim, so the `LLM Generation` trace it emits (provider attempts, fallbacks,
 * router latency) nests under the span that made the call instead of arriving as a twin trace that
 * only shares a session id. The model config cannot carry them — it is built once per layer, and the
 * ids are per call — which is why they ride here with `usage`.
 *
 * Each tool's `strict: null` is dropped too: the provider sends it for every tool without a strict
 * annotation, and some upstreams reject a null `strict`, failing the whole turn. Absent means the same.
 */
const withPerCallFields = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
	HttpClient.mapRequestEffect(client, (request) =>
		splicePerCallFields(request).pipe(Effect.orElseSucceed(() => request)),
	)

const decodeJsonBody = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

const splicePerCallFields = (
	request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientRequest.HttpClientRequest, Schema.SchemaError | HttpBody.HttpBodyError> =>
	Effect.gen(function* () {
		const body = request.body
		if (body._tag !== "Uint8Array") return request
		const decoded = yield* decodeJsonBody(new TextDecoder().decode(body.body))
		if (typeof decoded !== "object" || decoded === null || Arr.isArray(decoded)) return request
		const span = yield* Effect.option(Effect.currentParentSpan)
		const trace = {
			...("trace" in decoded && typeof decoded.trace === "object" ? decoded.trace : undefined),
			...(Option.isSome(span)
				? { trace_id: span.value.traceId, parent_span_id: span.value.spanId }
				: undefined),
		}
		return yield* HttpClientRequest.bodyJson(
			request,
			withStableCacheBreakpoint({
				...decoded,
				...("tools" in decoded && Arr.isArray(decoded.tools)
					? {
							tools: Arr.map(decoded.tools, (tool) =>
								Predicate.isObject(tool) ? dropNullStrict(tool) : tool,
							),
						}
					: undefined),
				usage: { include: true },
				// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.keys would need a cast
				...(Object.keys(trace).length === 0 ? undefined : { trace }),
			}),
		)
	})

const dropNullStrict = (tool: Record<PropertyKey, unknown>): Record<PropertyKey, unknown> => {
	const fn = tool.function
	if (!Predicate.isObject(fn) || fn.strict !== null) return tool
	const { strict: _strict, ...rest } = fn
	return { ...tool, function: rest }
}

/** Model families that cache at marked blocks only; the others cache any repeated prefix. */
const CACHES_AT_BREAKPOINTS = /^(anthropic|openai)\//

const messageText = (content: unknown): string | undefined => {
	if (typeof content === "string") return content
	const first = Arr.isArray(content) ? content[0] : undefined
	return Predicate.isObject(first) && typeof first.text === "string" ? first.text : undefined
}

/** The engine's `<run-status>` line: derived per call, so no two requests carry the same one. */
const isRunStatus = (message: unknown): boolean =>
	Predicate.isObject(message) && Str.startsWith("<run-status>")(messageText(message.content) ?? "")

/** A message of one of `roles` with the cache breakpoint on its text; none when it has no plain text. */
const markCacheBreakpoint = (
	message: unknown,
	cacheControl: unknown,
	roles: ReadonlyArray<string> = ["user", "tool"],
): Option.Option<Record<PropertyKey, unknown>> => {
	if (!Predicate.isObject(message) || typeof message.role !== "string" || !roles.includes(message.role)) {
		return Option.none()
	}
	// The provider sends user and tool text as a string, and system text as one text block.
	const text = messageText(message.content)
	return text !== undefined &&
		text !== "" &&
		(typeof message.content === "string" || isOneBlock(message.content))
		? Option.some({ ...message, content: [{ type: "text", text, cache_control: cacheControl }] })
		: Option.none()
}

const isOneBlock = (content: unknown): boolean =>
	Arr.isArray(content) &&
	content.length === 1 &&
	Predicate.isObject(content[0]) &&
	content[0].type === "text"

/**
 * A second breakpoint on the last leading system message, so the tools and instructions are cached
 * on their own. With only the rolling breakpoint, a run's first call wrote its whole prompt and read
 * none of it: no earlier run had stored the shared prefix at a boundary this run's lookup checks.
 */
const withInstructionsBreakpoint = (
	messages: ReadonlyArray<unknown>,
	cacheControl: unknown,
): ReadonlyArray<unknown> => {
	const leading = Arr.findFirstIndex(
		messages,
		(message) => !Predicate.isObject(message) || message.role !== "system",
	).pipe(Option.getOrElse(() => messages.length))
	// A system-only request has no conversation after its instructions to separate them from.
	if (leading === 0 || leading === messages.length) return messages
	return markCacheBreakpoint(messages[leading - 1], cacheControl, ["system"]).pipe(
		Option.flatMap((marked) => Arr.replace(messages, leading - 1, marked)),
		Option.getOrElse(() => messages),
	)
}

/**
 * Where a model that caches at marked blocks stores the request. The root `cache_control` marks the
 * request's last block; it moves off the engine's `<run-status>` line, which differs on every call
 * (a model wrote its whole history again each call), and the instructions get their own breakpoint.
 */
const withStableCacheBreakpoint = (body: Record<PropertyKey, unknown>): Record<PropertyKey, unknown> => {
	const { cache_control: cacheControl, ...rest } = body
	const { messages, model } = body
	if (cacheControl === undefined || !Arr.isArray(messages) || typeof model !== "string") return body
	if (!CACHES_AT_BREAKPOINTS.test(model)) return body
	const withInstructions = withInstructionsBreakpoint(messages, cacheControl)
	const index = messages.length - 2
	const moved = isRunStatus(messages.at(-1))
		? markCacheBreakpoint(messages[index], cacheControl).pipe(
				Option.flatMap((marked) => Arr.replace(withInstructions, index, marked)),
			)
		: Option.none()
	return Option.match(moved, {
		onNone: () => ({ ...body, messages: withInstructions }),
		onSome: (both) => ({ ...rest, messages: both }),
	})
}

/** The HTTP client every OpenRouter call goes out on, with the app-attribution headers. */
const openRouterHttp = Layer.effect(HttpClient.HttpClient)(
	Effect.map(HttpClient.HttpClient, (client) =>
		HttpClient.mapRequest(
			client,
			HttpClientRequest.setHeaders({
				"HTTP-Referer": OPENROUTER_APP_URL,
				"X-Title": OPENROUTER_APP_TITLE,
			}),
		),
	),
)

/** The OpenRouter client on the settings' key and region. */
export const layerOpenRouterClient = (
	settings: LlmSettings,
	http: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
): Layer.Layer<OpenRouterClient.OpenRouterClient> =>
	OpenRouterClient.layer({
		apiKey: readSecret(settings, "OPENROUTER_API_KEY") ?? Redacted.make(""),
		apiUrl: openRouterApiUrl(settings),
		transformClient: withPerCallFields,
	}).pipe(Layer.provide(openRouterHttp.pipe(Layer.provide(http))))

/**
 * Settings for an org that brought its own OpenRouter key: that key, and OpenRouter whatever this
 * deploy's provider is, since the key is only good there.
 */
export const withOrgOpenRouterKey = (settings: LlmSettings, apiKey: Redacted.Redacted): LlmSettings => ({
	...settings,
	OPENROUTER_API_KEY: apiKey,
	MAPLE_LLM_PROVIDER: "openrouter",
})

/** The endpoint the OpenAI-compatible client points at, and the key it authenticates with. */
const openAiCompatEndpoint = (
	settings: LlmSettings,
	accountId: string,
): { readonly apiUrl: string; readonly apiKey: Redacted.Redacted } =>
	resolveLlmProvider(settings) === "openai"
		? {
				apiUrl: readString(settings, "OPENAI_BASE_URL") ?? DEFAULT_OPENAI_BASE_URL,
				apiKey: readSecret(settings, "OPENAI_API_KEY") ?? Redacted.make(""),
			}
		: {
				// The URL the shim already matches: `.../ai/v1/chat/completions`.
				apiUrl: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`,
				apiKey: readSecret(settings, "CLOUDFLARE_API_KEY") ?? Redacted.make(BINDING_PLACEHOLDER),
			}

/** What an org's own provider resolves to, as the agent needs it: no service types here. */
export interface OrgModelProviderChoice {
	readonly provider: "openrouter" | "openai" | "anthropic" | "custom"
	readonly protocol: "openai" | "anthropic"
	/** Absent: the provider's well-known endpoint. */
	readonly baseUrl?: string
	/** Absent: the provider's default model. */
	readonly model?: string
	/** A stored key, or the OIDC token minted for a federated row: both travel as a bearer. */
	readonly credential?: Redacted.Redacted
}

/**
 * The org's own provider as settings overrides. No choice, no credential, or a `maple` row keeps the
 * deployment's own account: there is nothing to override then.
 *
 * Provider-specific model ids stay provider-scoped, exactly as the environment's are, so a custom
 * endpoint's model never rides into an OpenRouter call.
 */
export const withOrgModelProvider = (
	settings: LlmSettings,
	choice: OrgModelProviderChoice | undefined,
): LlmSettings => {
	if (choice === undefined || choice.credential === undefined) return settings
	if (choice.provider === "openrouter") return withOrgOpenRouterKey(settings, choice.credential)
	return choice.protocol === "anthropic"
		? {
				...settings,
				MAPLE_LLM_PROVIDER: "anthropic",
				ANTHROPIC_API_KEY: choice.credential,
				...(choice.baseUrl === undefined ? undefined : { ANTHROPIC_BASE_URL: choice.baseUrl }),
				...(choice.model === undefined ? undefined : { MAPLE_TRIAGE_MODEL_ANTHROPIC: choice.model }),
			}
		: {
				...settings,
				MAPLE_LLM_PROVIDER: "openai",
				OPENAI_API_KEY: choice.credential,
				...(choice.baseUrl === undefined ? undefined : { OPENAI_BASE_URL: choice.baseUrl }),
				...(choice.model === undefined ? undefined : { MAPLE_TRIAGE_MODEL_OPENAI: choice.model }),
			}
}

/**
 * The runnable LLM stack — every provider client, so the switch stays a pure env flip.
 *
 * The Workers AI shim sits in the stack unconditionally: it only intercepts POSTs to the Workers AI
 * chat URL, so it is inert for OpenRouter and `openai` traffic. `workersAi` is the gateway binding;
 * without it the shim is a no-op and Workers AI requests go out over `fetch` to the REST endpoint.
 *
 * `workers-ai` and `openai` share one client because they share one Context tag and one request
 * shape: {@link openAiCompatEndpoint} is what decides which endpoint it actually holds.
 */
export const layerLlm = (
	settings: LlmSettings,
	workersAi: Option.Option<WorkersAiBinding> = Option.none(),
): Layer.Layer<LlmClients> => {
	const accountId = readString(settings, "CLOUDFLARE_ACCOUNT_ID") ?? BINDING_PLACEHOLDER
	// The binding shim wraps `fetch`: a Workers AI call the shim answers from the binding never
	// reaches it, and everything else goes out over the network as usual.
	const http = layerWorkersAi(workersAi).pipe(Layer.provide(FetchHttpClient.layer))
	const openAi = openAiCompatEndpoint(settings, accountId)
	return Layer.mergeAll(
		layerOpenRouterClient(settings, http),
		OpenAiClient.layer({ apiKey: openAi.apiKey, apiUrl: openAi.apiUrl }).pipe(Layer.provide(http)),
		// Native Messages API, for the `anthropic` provider and a custom endpoint of that shape.
		AnthropicClient.layer({
			apiKey: readSecret(settings, "ANTHROPIC_API_KEY") ?? Redacted.make(""),
			apiUrl: readString(settings, "ANTHROPIC_BASE_URL") ?? DEFAULT_ANTHROPIC_BASE_URL,
		}).pipe(Layer.provide(http)),
	)
}

/**
 * The decision model, Clef on Workers AI.
 *
 * Clef is a native `ai/run` model, not a chat completion, which is why this is its own layer rather
 * than another entry in {@link resolveTriageModel}. It rides the same binding shim as the Workers
 * AI chat path: keyless through the gateway binding where there is one, the REST endpoint with
 * `CLOUDFLARE_API_KEY` where there is not (dev).
 */
export const layerDecisionModel = (
	settings: LlmSettings,
	workersAi: Option.Option<WorkersAiBinding> = Option.none(),
): Layer.Layer<DecisionModel.DecisionModel> =>
	// The fallback only fills the layer: with no EU decision model the triage route never calls it.
	WorkersAiDecisionModel.layer({
		model: resolveDecisionModel(settings) ?? DEFAULT_DECISION_MODEL,
		accountId: readString(settings, "CLOUDFLARE_ACCOUNT_ID") ?? BINDING_PLACEHOLDER,
		apiKey: Redacted.value(
			readSecret(settings, "CLOUDFLARE_API_KEY") ?? Redacted.make(BINDING_PLACEHOLDER),
		),
	}).pipe(Layer.provide(layerWorkersAi(workersAi).pipe(Layer.provide(FetchHttpClient.layer))))

/**
 * The decision model this deploy asks, so a verdict can record what answered it. Undefined in the
 * EU unless configured: nothing pins Workers AI inference to the EU, and the gate reads no verdict
 * as "investigate".
 */
export const resolveDecisionModel = (settings: LlmSettings): string | undefined =>
	readString(settings, "MAPLE_DECISION_MODEL") ??
	(openRouterRegion(settings) === "eu" ? undefined : DEFAULT_DECISION_MODEL)

/**
 * The embedder the PR review's feedback filter compares findings with, on the endpoint the deployment
 * already pays for: OpenRouter whichever provider the agents run on, or an `openai` deployment's own
 * endpoint — Workers AI's binding shim only answers chat. Its `OpenAiClient` is private to this
 * layer, so it never replaces the one `layerLlm` provides. Without a key there is no embedder, and
 * the filter is off.
 */
export const layerFindingEmbedder = (settings: LlmSettings): Layer.Layer<FindingEmbedder> => {
	const onOpenAi = resolveLlmProvider(settings) === "openai"
	const apiKey = readSecret(settings, onOpenAi ? "OPENAI_API_KEY" : "OPENROUTER_API_KEY")
	// OpenRouter's EU endpoint serves no provider for the embedding model, so there is no embedder there.
	if (apiKey === undefined || (!onOpenAi && openRouterRegion(settings) === "eu"))
		return FindingEmbedder.none
	// The ids differ the way the chat models do: OpenRouter namespaces the vendor, a direct endpoint
	// does not.
	const model = onOpenAi ? DEFAULT_OPENAI_EMBEDDING_MODEL : DEFAULT_EMBEDDING_MODEL
	const apiUrl = onOpenAi
		? (readString(settings, "OPENAI_BASE_URL") ?? DEFAULT_OPENAI_BASE_URL)
		: openRouterApiUrl(settings)
	return Layer.effect(FindingEmbedder)(
		Effect.map(OpenAiEmbeddingModel.make({ model }), (embeddings) =>
			Option.some({
				model,
				embed: (inputs: ReadonlyArray<string>) =>
					embeddings.embedMany(inputs).pipe(
						Effect.mapBoth({
							onSuccess: (response) =>
								Arr.map(response.embeddings, (embedding) => embedding.vector),
							onFailure: (error) =>
								new PrReviewEmbeddingError({ message: error.message, model, cause: error }),
						}),
					),
			}),
		),
	).pipe(
		Layer.provide(
			OpenAiClient.layer({ apiKey, apiUrl }).pipe(
				Layer.provide(openRouterHttp.pipe(Layer.provide(FetchHttpClient.layer))),
			),
		),
	)
}

/** {@link layerLlm} on the settings the graph's ConfigProvider holds. */
export const layerLlmFromConfig = (
	workersAi: Option.Option<WorkersAiBinding> = Option.none(),
): Layer.Layer<LlmClients> =>
	Layer.unwrap(Effect.map(loadLlmSettings, (settings) => layerLlm(settings, workersAi)))

/** {@link layerDecisionModel} on the settings the graph's ConfigProvider holds. */
export const layerDecisionModelFromConfig = (
	workersAi: Option.Option<WorkersAiBinding> = Option.none(),
): Layer.Layer<DecisionModel.DecisionModel> =>
	Layer.unwrap(Effect.map(loadLlmSettings, (settings) => layerDecisionModel(settings, workersAi)))

/** {@link layerFindingEmbedder} on the settings the graph's ConfigProvider holds. */
export const FindingEmbedderFromConfigLive: Layer.Layer<FindingEmbedder> = Layer.unwrap(
	Effect.map(loadLlmSettings, layerFindingEmbedder),
)
