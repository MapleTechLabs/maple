import {
	Array as Arr,
	Config,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	Redacted,
	String as Str,
} from "effect"
import { trySyncOrUndefined } from "../shared/try-sync.js"

/**
 * Resolve the ingest endpoint.
 *
 * Priority: MAPLE_ENDPOINT > OTEL_EXPORTER_OTLP_ENDPOINT.
 *
 * The OTel-standard env var is included as a fallback so the maple-k8s-infra
 * chart's auto-instrumentation (which sets OTEL_EXPORTER_OTLP_ENDPOINT to the
 * in-cluster agent) configures Maple's SDK with no extra app-side wiring. The
 * Maple-specific name still wins when set, to preserve existing setups.
 */
export const endpoint = Effect.gen(function* () {
	const maple = yield* Config.option(Config.String("MAPLE_ENDPOINT"))
	if (Option.isSome(maple)) return maple
	return yield* Config.option(Config.String("OTEL_EXPORTER_OTLP_ENDPOINT"))
})

/**
 * Resolve the Maple region (`us` | `eu`) from `MAPLE_REGION`. Only consulted
 * when no endpoint is configured anywhere; an unknown value warns and falls
 * back to `us`.
 */
export const region = Config.option(Config.String("MAPLE_REGION"))

/** Resolve the Maple ingest key from environment. */
export const ingestKey = Config.option(Config.Redacted("MAPLE_INGEST_KEY"))

/**
 * Resolve service version / commit SHA from platform-specific env vars.
 *
 * Priority: COMMIT_SHA > RAILWAY_GIT_COMMIT_SHA > VERCEL_GIT_COMMIT_SHA
 *         > CF_PAGES_COMMIT_SHA > RENDER_GIT_COMMIT
 */
export const serviceVersion = Config.option(
	Config.String("COMMIT_SHA").pipe(
		Config.orElse(() => Config.String("RAILWAY_GIT_COMMIT_SHA")),
		Config.orElse(() => Config.String("VERCEL_GIT_COMMIT_SHA")),
		Config.orElse(() => Config.String("CF_PAGES_COMMIT_SHA")),
		Config.orElse(() => Config.String("RENDER_GIT_COMMIT")),
	),
)

/**
 * Resolve deployment environment from platform-specific env vars.
 *
 * Priority: MAPLE_ENVIRONMENT > RAILWAY_ENVIRONMENT_NAME > DEPLOYMENT_ENV
 *         > VERCEL_ENV > NODE_ENV > "development"
 */
export const environment = Config.String("MAPLE_ENVIRONMENT").pipe(
	Config.orElse(() => Config.String("RAILWAY_ENVIRONMENT_NAME")),
	Config.orElse(() => Config.String("DEPLOYMENT_ENV")),
	Config.orElse(() => Config.String("VERCEL_ENV")),
	Config.orElse(() => Config.String("NODE_ENV")),
	Config.withDefault("development"),
)

/** OTel-standard service name override. */
export const otelServiceName = Config.option(Config.String("OTEL_SERVICE_NAME"))

/**
 * Resolve the canonical repository URL for `vcs.repository.url.full` from a
 * generic string lookup (env vars or Worker bindings).
 *
 * Priority: MAPLE_REPOSITORY_URL > GitHub Actions (GITHUB_SERVER_URL +
 * GITHUB_REPOSITORY) > Vercel git metadata (VERCEL_GIT_REPO_OWNER/SLUG).
 * Returns the canonical https URL — never an SSH remote or local path.
 */
export const resolveRepositoryUrl = (get: (key: string) => string | undefined): string | undefined => {
	const explicit = get("MAPLE_REPOSITORY_URL")
	if (explicit) return explicit
	const githubRepo = get("GITHUB_REPOSITORY")
	if (githubRepo) return `${get("GITHUB_SERVER_URL") ?? "https://github.com"}/${githubRepo}`
	const vercelOwner = get("VERCEL_GIT_REPO_OWNER")
	const vercelSlug = get("VERCEL_GIT_REPO_SLUG")
	if (vercelOwner && vercelSlug) return `https://github.com/${vercelOwner}/${vercelSlug}`
	return undefined
}

const REPOSITORY_URL_ENV_KEYS = [
	"MAPLE_REPOSITORY_URL",
	"GITHUB_REPOSITORY",
	"GITHUB_SERVER_URL",
	"VERCEL_GIT_REPO_OWNER",
	"VERCEL_GIT_REPO_SLUG",
] as const

/** Resolve the repository URL via the ConfigProvider (see resolveRepositoryUrl). */
export const repositoryUrl = Effect.gen(function* () {
	const values = new Map<string, string>()
	yield* Effect.forEach(REPOSITORY_URL_ENV_KEYS, (key) =>
		Config.option(Config.String(key)).pipe(
			Effect.map((value) => {
				if (Option.isSome(value)) values.set(key, value.value)
			}),
		),
	)
	return resolveRepositoryUrl((key) => values.get(key))
})

/**
 * Parse the OTel-standard `OTEL_RESOURCE_ATTRIBUTES` env var.
 *
 * Format per the OTel spec: comma-separated `key=value` pairs, values may be
 * URL-encoded. Used by the maple-k8s-infra chart to inject k8s.pod.ip /
 * k8s.pod.uid / k8s.namespace.name etc. via the downward API. We parse
 * defensively — malformed pairs are skipped, unparseable URL-encoded values
 * fall back to the raw string.
 */
export const parseOtelResourceAttributes = (input: string): Record<string, string> => {
	const result: Record<string, string> = {}
	for (const pair of Str.split(",")(input)) {
		const found = Str.indexOf("=")(pair)
		if (Option.isNone(found)) continue
		const eq = found.value
		const key = Str.trim(Str.slice(0, eq)(pair))
		if (!key) continue
		const raw = Str.trim(Str.slice(Num.increment(eq))(pair))
		// The spec allows URL-encoded values but doesn't require them, so a literal
		// `%` in the value is a decode failure and the raw string is the answer.
		result[key] = trySyncOrUndefined(() => decodeURIComponent(raw)) ?? raw
	}
	return result
}

/** Resolve and parse `OTEL_RESOURCE_ATTRIBUTES`. */
export const otelResourceAttributes = Effect.gen(function* () {
	const raw = yield* Config.option(Config.String("OTEL_RESOURCE_ATTRIBUTES"))
	return Option.match(raw, {
		onSome: (value) => parseOtelResourceAttributes(value),
		onNone: () => ({}),
	})
})

// OTel sampler names and what each means here. A child always follows its parent
// in this SDK, so a name and its `parentbased_` form are the same sampler.
type SamplerKind = "on" | "off" | "ratio"

const SAMPLERS = {
	always_on: "on",
	parentbased_always_on: "on",
	always_off: "off",
	parentbased_always_off: "off",
	traceidratio: "ratio",
	parentbased_traceidratio: "ratio",
} satisfies Record<string, SamplerKind>

const nonEmpty = (value: string | undefined): Option.Option<string> =>
	Option.filter(Option.map(Option.fromNullishOr(value), Str.trim), Str.isNonEmpty)

const defaultWarn = (message: string): void => console.warn(message)

/** The ratio sampler's argument; unset is the spec default of 1, anything else out of range warns. */
const ratioArgument = (raw: string | undefined, warn: (message: string) => void): number =>
	Option.match(nonEmpty(raw), {
		onNone: () => 1,
		onSome: (text) => {
			const ratio = Number(text)
			if (ratio >= 0 && ratio <= 1) return ratio
			warn(
				`[MapleServerSDK] OTEL_TRACES_SAMPLER_ARG must be a number between 0 and 1; got "${text}". Sampling every trace.`,
			)
			return 1
		},
	})

/**
 * The share of root traces to keep, from the OTel-standard `OTEL_TRACES_SAMPLER`
 * and `OTEL_TRACES_SAMPLER_ARG`, read through a generic string lookup. Unset, or
 * a sampler this SDK cannot run (`jaeger_remote`, `xray`, ...), is `undefined`.
 */
export const resolveTraceSampleRate = (
	get: (key: string) => string | undefined,
	warn: (message: string) => void = defaultWarn,
): number | undefined =>
	Option.getOrUndefined(
		Option.flatMap(nonEmpty(get("OTEL_TRACES_SAMPLER")), (raw) => {
			const kind = Rec.get<string, SamplerKind>(SAMPLERS, Str.toLowerCase(raw))
			if (Option.isNone(kind)) {
				warn(
					`[MapleServerSDK] OTEL_TRACES_SAMPLER="${raw}" is not supported; sampling every trace. Supported: ${Arr.join(Rec.keys(SAMPLERS), ", ")}.`,
				)
				return Option.none()
			}
			if (kind.value === "on") return Option.some(1)
			if (kind.value === "off") return Option.some(0)
			return Option.some(ratioArgument(get("OTEL_TRACES_SAMPLER_ARG"), warn))
		}),
	)

/** Resolve the trace sample rate via the ConfigProvider (see resolveTraceSampleRate). */
export const traceSampleRate = Effect.gen(function* () {
	const sampler = yield* Config.option(Config.String("OTEL_TRACES_SAMPLER"))
	const argument = yield* Config.option(Config.String("OTEL_TRACES_SAMPLER_ARG"))
	const values = {
		OTEL_TRACES_SAMPLER: sampler,
		OTEL_TRACES_SAMPLER_ARG: argument,
	}
	return resolveTraceSampleRate((key) =>
		Option.getOrUndefined(Option.flatten(Rec.get<string, Option.Option<string>>(values, key))),
	)
	// An unreadable provider means no sampler was asked for: every trace is kept.
}).pipe(Effect.orElseSucceed(() => undefined))

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
// A value `fetch` refuses fails every export, and some runtimes quote it in the error they throw.
const HEADER_VALUE = /^[\x20-\x7e\x80-\xff]+$/

/**
 * Parse the OTel-standard `OTEL_EXPORTER_OTLP_HEADERS`: comma-separated `name=value` pairs,
 * values optionally URL-encoded. Names are lower-cased so a header the SDK sets itself
 * replaces one from here. A pair `fetch` would refuse is skipped, and only counted in the warning.
 */
export const parseOtlpHeaders = (
	input: string,
	warn: (message: string) => void = defaultWarn,
): Record<string, string> => {
	const parsed = Rec.mapKeys(parseOtelResourceAttributes(input), (name) => Str.toLowerCase(name))
	const valid = Rec.filter(parsed, (value, name) => HEADER_NAME.test(name) && HEADER_VALUE.test(value))
	const skipped = Num.subtract(Rec.size(parsed), Rec.size(valid))
	if (skipped > 0) {
		warn(
			`[MapleServerSDK] OTEL_EXPORTER_OTLP_HEADERS: skipped ${skipped} header(s) with an invalid name or value.`,
		)
	}
	return valid
}

/**
 * The export headers from the environment, through a generic string lookup. They belong to
 * the OTel-configured exporter, so they apply only when `OTEL_EXPORTER_OTLP_ENDPOINT` is the
 * endpoint in use: a credential meant for another backend never reaches Maple's ingest.
 */
export const resolveOtlpHeaders = (
	get: (key: string) => string | undefined,
	warn: (message: string) => void = defaultWarn,
): Record<string, string> => {
	// Any MAPLE_ENDPOINT the lookup returns, a blank one included, outranks the OTel endpoint.
	const usesOtlpEndpoint =
		Option.isNone(Option.fromNullishOr(get("MAPLE_ENDPOINT"))) &&
		Option.isSome(nonEmpty(get("OTEL_EXPORTER_OTLP_ENDPOINT")))
	return Option.match(
		Option.filter(nonEmpty(get("OTEL_EXPORTER_OTLP_HEADERS")), () => usesOtlpEndpoint),
		{
			onSome: (raw) => parseOtlpHeaders(raw, warn),
			onNone: () => ({}),
		},
	)
}

/** Resolve the export headers via the ConfigProvider. Redacted: they usually carry a credential. */
export const otlpHeaders = Effect.gen(function* () {
	const maple = yield* Config.option(Config.String("MAPLE_ENDPOINT"))
	const otlp = yield* Config.option(Config.String("OTEL_EXPORTER_OTLP_ENDPOINT"))
	const raw = yield* Config.option(Config.Redacted("OTEL_EXPORTER_OTLP_HEADERS"))
	const values = {
		MAPLE_ENDPOINT: maple,
		OTEL_EXPORTER_OTLP_ENDPOINT: otlp,
		OTEL_EXPORTER_OTLP_HEADERS: Option.map(raw, Redacted.value),
	}
	return resolveOtlpHeaders((key) =>
		Option.getOrUndefined(Option.flatten(Rec.get<string, Option.Option<string>>(values, key))),
	)
})
