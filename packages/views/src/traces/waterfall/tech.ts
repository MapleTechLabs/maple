import { dbSystemAccentClass } from "@maple/ui/lib/cloud-platforms/accents"
import { getDbStyle } from "../../service-map/graph/service-map-db-style"
import { humanizeDbSystem, pickAttr } from "@maple/views/service-map/trace-flow/cloud-platforms"
import { DB_ICON } from "@maple/views/service-map/map/node-card"
import { resolveRuntimeGlyph } from "@maple/views/service-map/map/runtime"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { modelVendorIcon } from "../../lib/ai-vendor"
import { effectUiSpan, phaseLabel, queryTriggerLabel, sourceMark } from "../effect-ui"
import { Array as Arr, String as Str, Option } from "effect"

// The marks a waterfall row carries: what the span called (gen_ai, then db, messaging, rpc,
// the order Jaeger and Uptrace settle on) and what runs the service it enters.

export interface Mark {
	readonly icon: IconName
	readonly label: string
	/** Tint for single-colour glyphs; empty for brand marks that carry their own colours. */
	readonly className: string
}

const MUTED = "text-muted-foreground"

/** `pickAttr`, trimmed and lowercased for the lookups below. */
const systemOf = (attrs: Record<string, string>, ...keys: ReadonlyArray<string>): string | null =>
	Option.getOrNull(
		Option.map(Option.fromNullishOr(pickAttr(attrs, ...keys)), (value) =>
			Str.toLowerCase(Str.trim(value)),
		),
	)

const titleCase = (system: string): string =>
	Arr.join(
		Arr.map(
			Arr.filter(Str.split(/[._\s-]+/)(system), (word) => word !== ""),
			(word) => `${Str.toUpperCase(Str.takeLeft(1)(word))}${Str.slice(1)(word)}`,
		),
		" ",
	)

// `gen_ai.provider.name` values (and the older `gen_ai.system`): the `modelVendorIcon` slug, the
// name a reader knows, and the product's own mark where it has one. Anything else keeps its own
// value as the slug.
const GEN_AI_PROVIDERS = new Map<string, Readonly<{ vendor: string; label: string; icon?: IconName }>>([
	["anthropic", { vendor: "anthropic", label: "Anthropic" }],
	["openai", { vendor: "openai", label: "OpenAI" }],
	["openrouter", { vendor: "openrouter", label: "OpenRouter" }],
	["cohere", { vendor: "cohere", label: "Cohere" }],
	["deepseek", { vendor: "deepseek", label: "DeepSeek" }],
	["perplexity", { vendor: "perplexity", label: "Perplexity" }],
	["groq", { vendor: "groq", label: "Groq" }],
	["mistral_ai", { vendor: "mistralai", label: "Mistral" }],
	["x_ai", { vendor: "x-ai", label: "xAI" }],
	["xai", { vendor: "x-ai", label: "xAI" }],
	["aws.bedrock", { vendor: "amazon", label: "AWS Bedrock", icon: "AwsIcon" }],
	["azure.ai.inference", { vendor: "microsoft", label: "Azure AI", icon: "AzureIcon" }],
	["az.ai.inference", { vendor: "microsoft", label: "Azure AI", icon: "AzureIcon" }],
	["azure.ai.openai", { vendor: "microsoft", label: "Azure OpenAI", icon: "AzureIcon" }],
	["az.ai.openai", { vendor: "microsoft", label: "Azure OpenAI", icon: "AzureIcon" }],
	["gcp.gemini", { vendor: "google", label: "Gemini", icon: "GeminiIcon" }],
	["gemini", { vendor: "google", label: "Gemini", icon: "GeminiIcon" }],
	["gcp.gen_ai", { vendor: "google", label: "Google Gen AI" }],
	["gcp.vertex_ai", { vendor: "google", label: "Vertex AI", icon: "GoogleCloudIcon" }],
	["vertex_ai", { vendor: "google", label: "Vertex AI", icon: "GoogleCloudIcon" }],
	["ibm.watsonx.ai", { vendor: "ibm-granite", label: "watsonx" }],
])

const genAi = (attrs: Record<string, string>): Mark | null => {
	const provider = systemOf(attrs, "gen_ai.provider.name", "gen_ai.system")
	if (provider === null) return null
	const known = GEN_AI_PROVIDERS.get(provider)
	return {
		icon: known?.icon ?? modelVendorIcon({ vendorSlug: known?.vendor ?? provider, family: null }),
		label: `LLM call · ${known?.label ?? titleCase(provider)}`,
		className: MUTED,
	}
}

const database = (attrs: Record<string, string>): Mark | null => {
	const system = systemOf(attrs, "db.system.name", "db.system")
	if (system === null) return null
	const style = getDbStyle(system)
	return {
		icon: DB_ICON[style.icon],
		label: humanizeDbSystem(system),
		className: style.branded ? "" : dbSystemAccentClass(system),
	}
}

const MESSAGING_ICONS = new Map<string, IconName>([
	["kafka", "KafkaIcon"],
	["nats", "NatsIcon"],
	["rabbitmq", "RabbitmqIcon"],
	["gcp_pubsub", "GooglePubSubIcon"],
	["aws_sqs", "AwsIcon"],
	["aws.sqs", "AwsIcon"],
	["aws_sns", "AwsIcon"],
	["aws.sns", "AwsIcon"],
	["cloudflare_queues", "CloudflareBrandIcon"],
])

const MESSAGING_LABELS = new Map([
	["kafka", "Kafka"],
	["nats", "NATS"],
	["rabbitmq", "RabbitMQ"],
	["gcp_pubsub", "Pub/Sub"],
	["aws_sqs", "SQS"],
	["aws.sqs", "SQS"],
	["aws_sns", "SNS"],
	["aws.sns", "SNS"],
	["cloudflare_queues", "Cloudflare Queues"],
])

const messaging = (attrs: Record<string, string>): Mark | null => {
	const system = systemOf(attrs, "messaging.system")
	if (system === null) return null
	const icon = MESSAGING_ICONS.get(system)
	return {
		icon: icon ?? "PaperPlaneIcon",
		label: MESSAGING_LABELS.get(system) ?? titleCase(system),
		className: icon === undefined || icon === "KafkaIcon" ? MUTED : "",
	}
}

const RPC_LABELS = new Map([
	["grpc", "gRPC"],
	["connect_rpc", "Connect RPC"],
	["jsonrpc", "JSON-RPC"],
	["java_rmi", "Java RMI"],
	["dotnet_wcf", "WCF"],
	["apache_dubbo", "Dubbo"],
	["aws-api", "AWS API"],
])

const rpc = (attrs: Record<string, string>): Mark | null => {
	const system = systemOf(attrs, "rpc.system")
	if (system === null) return null
	const isAws = system === "aws-api"
	return {
		icon: isAws ? "AwsIcon" : "ConnectionIcon",
		label: RPC_LABELS.get(system) ?? titleCase(system),
		className: isAws ? "" : MUTED,
	}
}

/** An Effect UI Command, query fetch, slow phase or navigation. */
const effectUi = (spanName: string, attrs: Record<string, string>): Mark | null => {
	const ui = effectUiSpan(spanName, attrs)
	if (ui === null) return null
	switch (ui.kind) {
		case "command": {
			// The mark is what set the Command off: a click, a mount, another Command.
			const source = ui.source === null ? null : sourceMark(ui.source, ui.sourceName)
			const from = ui.message === null ? "" : ` · from ${ui.message}`
			return {
				icon: source?.icon ?? "CursorPointerIcon",
				label: `Effect UI command${from}${source === null ? "" : ` (${source.text})`}`,
				className: MUTED,
			}
		}
		case "query":
			return {
				icon: "ArrowRotateClockwiseIcon",
				label: `Effect UI query · ${queryTriggerLabel(ui.trigger)}`,
				className: MUTED,
			}
		case "phase":
			return {
				icon: "CircleHalfDottedClockIcon",
				label: `Slow ${phaseLabel(ui.phase)}${ui.component === null ? "" : ` · ${ui.component}`}`,
				className: "text-severity-warn",
			}
		case "navigation":
			return {
				icon: "CompassIcon",
				label: ui.navigation === "pageload" ? `Page load · ${ui.path}` : `Navigation · ${ui.path}`,
				className: MUTED,
			}
	}
}

/** What this span called, from its own attributes; null when it names no system. */
export const spanTech = (attrs: Record<string, string>, spanName = ""): Mark | null =>
	genAi(attrs) ?? database(attrs) ?? messaging(attrs) ?? rpc(attrs) ?? effectUi(spanName, attrs)

const EFFECT_SDKS = new Set(["effect", "@maple-dev/effect-sdk"])

const glyphOf = (resource: Record<string, string>, key: string) => {
	const name = pickAttr(resource, key)
	return name === null ? null : resolveRuntimeGlyph(name)
}

/**
 * What runs the service, from its resource: the Effect mark when the Effect SDK reported the
 * span, else the runtime (`process.runtime.name`, then `telemetry.sdk.language` when the
 * runtime is missing or has no glyph); null when neither has one.
 */
export const serviceRuntime = (resource: Record<string, string>): Mark | null => {
	const named = glyphOf(resource, "process.runtime.name")
	const runtime =
		named === null || named.icon === null ? (glyphOf(resource, "telemetry.sdk.language") ?? named) : named
	const sdk = systemOf(resource, "telemetry.sdk.name")
	if (sdk !== null && EFFECT_SDKS.has(sdk))
		return {
			icon: "EffectIcon",
			label: runtime === null ? "Effect" : `Effect on ${runtime.full}`,
			className: "text-foreground",
		}
	if (runtime === null || runtime.icon === null) return null
	return { icon: runtime.icon, label: runtime.full, className: MUTED }
}
