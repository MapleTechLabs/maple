import { type MapleRegion, resolveIngestEndpoint } from "@maple/browser-session/region"
import { isCommitSha } from "@maple/browser-session/commit-sha"
import { Effect, Option, Redacted } from "effect"
import * as EnvConfig from "./config.js"
import { getContainerAttributes } from "./container.js"
import { getAutoPlatformAttributes } from "./platform.js"

const stringOrUndefined = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined

/**
 * Per-process (per-isolate, on Cloudflare Workers) service instance ID. Stamped
 * onto every resource so downstream dashboards can attribute traces/metrics to
 * the specific replica that emitted them — required by maple-telemetry-
 * conventions to match the Rust ingest gateway, which also emits a fresh UUID
 * per process. `crypto.randomUUID` is available in Node ≥19 and on workerd.
 *
 * Generated lazily on first use rather than at module load: Cloudflare Workers
 * disallow random generation (and other I/O) in global scope during script
 * upload validation. The UUID is memoized so it stays stable for the isolate's
 * lifetime — `resolveResource` runs inside a request handler, so the first call
 * stamps the ID and every subsequent resource reuses it.
 */
let serviceInstanceId: string | undefined
const getServiceInstanceId = (): string => (serviceInstanceId ??= crypto.randomUUID())

/**
 * Subset of `MapleConfig` consumed by `resolveResource` — declared inline so
 * this module doesn't have to import the full server `MapleConfig`/
 * `CloudflareConfig` type and create a circular import.
 */
export interface ResourceConfigInput {
	readonly serviceName?: string | undefined
	readonly serviceVersion?: string | undefined
	/**
	 * Logical group this service belongs to, emitted as the OTel
	 * `service.namespace` resource attribute. Optional — only stamped when set,
	 * so external apps choose their own (or none). Can also be supplied via
	 * `OTEL_RESOURCE_ATTRIBUTES=service.namespace=…`, which overrides this.
	 */
	readonly serviceNamespace?: string | undefined
	readonly environment?: string | undefined
	readonly endpoint?: string | undefined
	readonly region?: MapleRegion | undefined
	readonly ingestKey?: string | undefined
	readonly attributes?: Record<string, unknown> | undefined
	readonly sdkType?: "server" | "cloudflare" | "client" | undefined
	/**
	 * Canonical https URL of the source repository, emitted as the OTel
	 * `vcs.repository.url.full` resource attribute. When omitted, falls back to
	 * `MAPLE_REPOSITORY_URL`, then GitHub Actions / Vercel git env metadata.
	 */
	readonly repositoryUrl?: string | undefined
}

/** An explicit `attributes` entry beats one from OTEL_RESOURCE_ATTRIBUTES. */
const identityAttribute = (
	configAttributes: Record<string, unknown> | undefined,
	envAttributes: Record<string, unknown>,
	key: "service.name" | "service.version",
): string | undefined => stringOrUndefined(configAttributes?.[key]) ?? stringOrUndefined(envAttributes[key])

/**
 * `serviceName`/`serviceVersion` are the only source of these keys, so both exporters
 * emit one value each instead of the generic entry and the dedicated field disagreeing.
 */
const dropIdentityAttributes = (attributes: Record<string, unknown>): void => {
	delete attributes["service.name"]
	delete attributes["service.version"]
}

export interface ResolvedResource {
	/**
	 * Always resolves — the region's endpoint is the final fallback, so this
	 * is deliberately NOT optional. Presets disable themselves on a missing
	 * ingest key, never on a missing endpoint.
	 */
	readonly endpoint: string
	readonly ingestKey: Redacted.Redacted | undefined
	/**
	 * Extra export request headers from `OTEL_EXPORTER_OTLP_HEADERS`, names lower-cased; empty
	 * unless `OTEL_EXPORTER_OTLP_ENDPOINT` is the endpoint in use. They may hold a credential:
	 * never log them or copy them into an attribute.
	 */
	readonly headers: Record<string, string>
	readonly resource: {
		readonly serviceName: string
		readonly serviceVersion: string | undefined
		readonly attributes: Record<string, unknown>
	}
	readonly environment: string | undefined
}

/**
 * Resolve the OpenTelemetry resource (service name, version, environment,
 * attributes) and ingest endpoint/key from a mix of programmatic config,
 * Maple-specific env vars, OTel-spec env vars, and the auto-detected platform
 * attributes.
 *
 * Precedence for resource attributes (lowest → highest):
 *   1. Auto-detected OTel platform attributes (runtime detection + well-known env vars)
 *   2. SDK-baked attributes (`maple.sdk.type`, `deployment.*`)
 *   3. `OTEL_RESOURCE_ATTRIBUTES` env var (e.g. maple-k8s-infra chart's
 *      downward-API pod metadata injection)
 *   4. Programmatic `config.attributes`
 *
 * Matches the OTel spec's "later writers win" rule. Shared by the server preset
 * (`Otlp.layerJson`-based) and the Cloudflare preset (custom flushable
 * tracer/logger) so both stamp identical resources on outgoing telemetry.
 */
export const resolveResource = Effect.fn("resolveResource")(function* (config: ResourceConfigInput) {
	const envEndpoint = yield* EnvConfig.endpoint
	const envRegion = yield* EnvConfig.region
	// Any explicit URL, programmatic or env, beats any region: a collector the
	// k8s chart injects must not be bypassed by a region set in code.
	const endpoint = resolveIngestEndpoint({
		endpoints: [config.endpoint, Option.getOrUndefined(envEndpoint)],
		regions: [config.region, Option.getOrUndefined(envRegion)],
	})

	const envIngestKey = yield* EnvConfig.ingestKey
	const ingestKey = config.ingestKey ? Redacted.make(config.ingestKey) : Option.getOrUndefined(envIngestKey)
	// An endpoint set in code is not the OTel-configured exporter, so its headers stay out.
	const envHeaders = yield* EnvConfig.otlpHeaders
	const headers = config.endpoint ? {} : envHeaders

	// Only OTEL_SERVICE_NAME may override `service.name` from OTEL_RESOURCE_ATTRIBUTES (OTel spec).
	const envResourceAttributes = yield* EnvConfig.otelResourceAttributes

	const envServiceVersion = yield* EnvConfig.serviceVersion
	const serviceVersion =
		config.serviceVersion ??
		identityAttribute(config.attributes, envResourceAttributes, "service.version") ??
		Option.getOrUndefined(envServiceVersion)

	const envRepositoryUrl = yield* EnvConfig.repositoryUrl
	const repositoryUrl = config.repositoryUrl ?? envRepositoryUrl
	// Prefer the platform-provided commit SHA; fall back to serviceVersion only
	// when it is itself SHA-shaped. Never shell out to git at runtime.
	const headRevision =
		Option.getOrUndefined(envServiceVersion) ?? (isCommitSha(serviceVersion) ? serviceVersion : undefined)

	const envEnvironment = yield* EnvConfig.environment
	const environment = config.environment ?? envEnvironment

	const envOtelServiceName = yield* EnvConfig.otelServiceName
	const serviceName =
		config.serviceName ??
		Option.getOrUndefined(envOtelServiceName) ??
		identityAttribute(config.attributes, envResourceAttributes, "service.name") ??
		"unknown"

	const attributes: Record<string, unknown> = {}
	Object.assign(attributes, getAutoPlatformAttributes())
	// Best-effort Docker identity (container.runtime / container.id) so app
	// telemetry correlates with docker_stats metrics. Lowest precedence — an
	// explicit OTEL_RESOURCE_ATTRIBUTES container.id overrides it below.
	Object.assign(attributes, getContainerAttributes())
	attributes["maple.sdk.type"] = config.sdkType ?? "server"
	attributes["service.instance.id"] = getServiceInstanceId()
	if (environment) {
		// Dual-emit: every Tinybird MV (`service_overview_spans_mv` et al.)
		// pre-extracts the legacy `deployment.environment` key, but query
		// consumers in `packages/query-engine/src/ch/queries/infra.ts` already
		// select on `deployment.environment.name` (the OTel-canonical key).
		// Emit both until the MVs migrate to `coalesce()`.
		attributes["deployment.environment"] = environment
		attributes["deployment.environment.name"] = environment
	}
	if (repositoryUrl) attributes["vcs.repository.url.full"] = repositoryUrl
	if (headRevision) attributes["vcs.ref.head.revision"] = headRevision
	if (config.serviceNamespace) attributes["service.namespace"] = config.serviceNamespace
	Object.assign(attributes, envResourceAttributes)
	if (config.attributes) Object.assign(attributes, config.attributes)
	dropIdentityAttributes(attributes)

	return {
		endpoint,
		ingestKey,
		headers,
		environment,
		resource: { serviceName, serviceVersion, attributes },
	} satisfies ResolvedResource
	// oxlint-disable-next-line maple/no-effect-or-die -- the SDK's layer contract has no error channel; bad resource config is the user's defect
}, Effect.orDie)

/**
 * Synchronous resource resolver for environments where reading from a
 * ConfigProvider would be overkill — specifically Cloudflare Workers, where
 * the per-isolate `env` binding is a plain `Record<string, unknown>` of
 * strings.
 *
 * Identical precedence rules to `resolveResource`, just reading from `env`
 * directly instead of `Config.string`. Used so the Cloudflare preset can be
 * built lazily-once-per-isolate without forcing the build itself to be wrapped
 * in an Effect.
 */
export const resolveResourceFromEnv = (
	env: Record<string, unknown>,
	config: ResourceConfigInput,
): ResolvedResource => {
	const endpoint = resolveIngestEndpoint({
		endpoints: [
			config.endpoint,
			stringOrUndefined(env.MAPLE_ENDPOINT),
			stringOrUndefined(env.OTEL_EXPORTER_OTLP_ENDPOINT),
		],
		regions: [config.region, stringOrUndefined(env.MAPLE_REGION)],
	})

	const rawIngestKey = stringOrUndefined(env.MAPLE_INGEST_KEY)
	const ingestKey = config.ingestKey
		? Redacted.make(config.ingestKey)
		: rawIngestKey
			? Redacted.make(rawIngestKey)
			: undefined

	const headers = config.endpoint
		? {}
		: EnvConfig.resolveOtlpHeaders((key) => stringOrUndefined(env[key]))

	const envCommitSha =
		stringOrUndefined(env.COMMIT_SHA) ??
		stringOrUndefined(env.RAILWAY_GIT_COMMIT_SHA) ??
		stringOrUndefined(env.VERCEL_GIT_COMMIT_SHA) ??
		stringOrUndefined(env.CF_PAGES_COMMIT_SHA) ??
		stringOrUndefined(env.RENDER_GIT_COMMIT)
	const rawResourceAttributes = stringOrUndefined(env.OTEL_RESOURCE_ATTRIBUTES)
	const envResourceAttributes = rawResourceAttributes
		? EnvConfig.parseOtelResourceAttributes(rawResourceAttributes)
		: {}

	const serviceVersion =
		config.serviceVersion ??
		identityAttribute(config.attributes, envResourceAttributes, "service.version") ??
		envCommitSha

	const repositoryUrl =
		config.repositoryUrl ?? EnvConfig.resolveRepositoryUrl((key) => stringOrUndefined(env[key]))
	// Prefer the platform-provided commit SHA; fall back to serviceVersion only
	// when it is itself SHA-shaped. Never shell out to git at runtime.
	const headRevision = envCommitSha ?? (isCommitSha(serviceVersion) ? serviceVersion : undefined)

	const environment =
		config.environment ??
		stringOrUndefined(env.MAPLE_ENVIRONMENT) ??
		stringOrUndefined(env.RAILWAY_ENVIRONMENT_NAME) ??
		stringOrUndefined(env.DEPLOYMENT_ENV) ??
		stringOrUndefined(env.VERCEL_ENV) ??
		stringOrUndefined(env.NODE_ENV) ??
		"development"

	const serviceName =
		config.serviceName ??
		stringOrUndefined(env.OTEL_SERVICE_NAME) ??
		identityAttribute(config.attributes, envResourceAttributes, "service.name") ??
		"unknown"

	const attributes: Record<string, unknown> = {}
	Object.assign(attributes, getAutoPlatformAttributes())
	attributes["maple.sdk.type"] = config.sdkType ?? "server"
	attributes["service.instance.id"] = getServiceInstanceId()
	if (environment) {
		// See resolveResource — dual-emit both keys until MVs coalesce.
		attributes["deployment.environment"] = environment
		attributes["deployment.environment.name"] = environment
	}
	if (repositoryUrl) attributes["vcs.repository.url.full"] = repositoryUrl
	if (headRevision) attributes["vcs.ref.head.revision"] = headRevision
	if (config.serviceNamespace) attributes["service.namespace"] = config.serviceNamespace
	Object.assign(attributes, envResourceAttributes)
	if (config.attributes) Object.assign(attributes, config.attributes)
	dropIdentityAttributes(attributes)

	return {
		endpoint,
		ingestKey,
		headers,
		environment,
		resource: { serviceName, serviceVersion, attributes },
	}
}
