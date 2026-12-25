import { getAutoPlatformAttributes } from "@maple-dev/effect-sdk/server"
import { Number as Num, Config, Effect, Layer, Option, Redacted, Array as Arr, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { FetchHttpClient, HttpBody } from "effect/http"
import { OtlpMetrics, OtlpResource, OtlpSerialization, OtlpTracer } from "effect/observability"
import { MAPLE_VERSION } from "@maple/local-server/version"

// Publishable ("pk") ingest token, baked into the distributed binary so CLI
// telemetry works on a fresh install with zero config. The `maple_pk_` class is
// the public-key tier meant to be embedded in clients — ingest-only, scoped to
// Maple's internal workspace, never a privileged key. Rotation means shipping a
// new CLI release. An explicit `MAPLE_INGEST_KEY` still wins (see below).
const DEFAULT_INGEST_KEY = "maple_pk_bwGJomBwDO4B15sopcuinQVqNFCDjhE2"

/** Unset and empty both read as absent. */
const nonEmptyString = (key: string) =>
	Config.option(Config.String(key)).pipe(Config.map(Option.filter((value) => value.length > 0)))

/**
 * Where this invocation is running. Without it every install reports the SDK default `development`,
 * indistinguishable from our own CI. `CI` is the de-facto standard; `MAPLE_ENVIRONMENT` still wins.
 */
const resolveEnvironment = Config.all({
	environment: nonEmptyString("MAPLE_ENVIRONMENT"),
	ci: nonEmptyString("CI"),
}).pipe(
	Config.map(({ environment, ci }) =>
		Option.getOrElse(environment, () => (Option.isSome(ci) ? "ci" : "cli")),
	),
)

/**
 * Resolve the CLI's own telemetry endpoint. Deliberately ignores `OTEL_EXPORTER_OTLP_ENDPOINT`
 * so exporting `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` for an instrumented app
 * (as `maple start` instructs) never causes `maple-cli` to pollute the user's local store.
 */
const resolveEndpoint = Config.all({
	maple: nonEmptyString("MAPLE_ENDPOINT"),
	region: Config.String("MAPLE_REGION").pipe(Config.withDefault("")),
}).pipe(
	Config.map(({ maple, region }) =>
		Option.match(maple, {
			onSome: (explicit) => Str.replace(/\/+$/, "")(explicit),
			onNone: () =>
				Str.toLowerCase(Str.trim(region)) === "eu"
					? "https://ingest.eu.maple.dev"
					: "https://ingest.maple.dev",
		}),
	),
)

// Scrubbing. The CLI exports to Maple's cloud, so nothing a user typed or
// stored may leave: SQL text, filter values, error messages (chDB quotes rows
// and literals), log bodies. Error identity survives as `exception.type`.

type TraceData = OtlpTracer.TraceData
type OtlpSpan = TraceData["resourceSpans"][number]["scopeSpans"][number]["spans"][number]
type SpanEvent = OtlpSpan["events"][number]

const DROPPED_KEYS = new Set([
	"db.query.text",
	"db.statement",
	"exception.message",
	"error.message",
	"effect.cause",
	"url.query",
	"http.request.body",
	"http.response.body",
	// User-typed filter values from query-engine operations (bare keys kept for older emitters).
	"service",
	"spanName",
	"sessionId",
	"maple.query.service",
	"maple.query.span_name",
	"maple.query.attribute_key",
	"maple.session.id",
])
// Header attributes carry credentials the HTTP tracer does not know to redact (the local server's
// `x-maple-maintenance-token`); no CLI dashboard reads them.
const DROPPED_KEY_PATTERN = /sql|^query\.filter\.|^http\.(?:request|response)\.header\./i

const attributeString = (attribute: OtlpResource.KeyValue): string | undefined =>
	typeof attribute.value.stringValue === "string" ? attribute.value.stringValue : undefined

const withString = (key: string, value: string): OtlpResource.KeyValue => ({
	key,
	value: { stringValue: value },
})

/** Command words and flag names only; positional arguments and flag values
 *  (SQL, trace ids, filter values) are dropped. */
export const sanitizeArgv = (argv: string): string => {
	const kept: string[] = []
	let commandWords = 0
	let leading = true
	for (const token of Str.split(/\s+/)(argv)) {
		if (token === "") continue
		if (Str.startsWith("-")(token)) {
			kept.push(Str.split("=")(token)[0] ?? token)
			leading = false
		} else if (leading && commandWords < 2 && /^[a-z][a-z-]*$/.test(token)) {
			kept.push(token)
			commandWords = Num.increment(commandWords)
		} else leading = false
	}
	return Arr.join(kept, " ")
}

/** argv as one string for `cli.argv`. An argument with whitespace is a value
 *  (a -d body field, a -H header, SQL), so it is masked before joining:
 *  otherwise a word in it that starts with `-` would pass as a flag name. */
export const argvAttribute = (argv: ReadonlyArray<string>): string =>
	Arr.join(
		Arr.map(argv, (arg) => (/\s/.test(arg) ? "_" : arg)),
		" ",
	)

/** Stack frames without the message lines or directory prefixes. */
export const sanitizeStack = (stack: string): string =>
	Arr.join(
		Arr.map(
			Arr.filter(Str.split("\n")(stack), (line) => /^\s+at\s/.test(line)),
			(line) => Str.replace(/(?:[A-Za-z]:)?[\\/][^\s():]*[\\/]([^\\/\s():]+)/g, "$1")(line),
		),
		"\n",
	)

export const scrubAttributes = (
	attributes: ReadonlyArray<OtlpResource.KeyValue>,
): Array<OtlpResource.KeyValue> =>
	Arr.flatMap(attributes, (attribute): Array<OtlpResource.KeyValue> => {
		const { key } = attribute
		if (DROPPED_KEYS.has(key) || DROPPED_KEY_PATTERN.test(key)) return []
		const value = attributeString(attribute)
		if (key === "cli.argv" && value !== undefined) return [withString(key, sanitizeArgv(value))]
		if (key === "exception.stacktrace" && value !== undefined)
			return [withString(key, sanitizeStack(value))]
		if (key === "url.full" && value !== undefined)
			return [withString(key, Str.replace(/[?#].*$/, "")(value))]
		return [attribute]
	})

const scrubEvent = (event: SpanEvent): SpanEvent => {
	// `Effect.log` inside a span becomes an event named after the message.
	const level = Arr.findFirst(event.attributes, (attribute) => attribute.key === "effect.logLevel")
	if (Option.isSome(level)) return { ...event, name: "log", attributes: [level.value] }
	return { ...event, attributes: scrubAttributes(event.attributes) }
}

export const scrubSpan = (span: OtlpSpan): OtlpSpan => ({
	...span,
	attributes: scrubAttributes(span.attributes),
	events: Arr.map(span.events, scrubEvent),
	links: Arr.map(span.links, (link) => ({ ...link, attributes: scrubAttributes(link.attributes) })),
	// The status message is the first error's message; the type is on the event.
	status: { code: span.status.code },
})

export const scrubTraceData = (data: TraceData): TraceData => ({
	resourceSpans: Arr.map(data.resourceSpans, (resourceSpan) => ({
		...resourceSpan,
		scopeSpans: Arr.map(resourceSpan.scopeSpans, (scopeSpan) => ({
			...scopeSpan,
			spans: Arr.map(scopeSpan.spans, scrubSpan),
		})),
	})),
})

/** JSON serialization with the scrubber applied at the export boundary. */
const ScrubbedSerialization = Layer.succeed(OtlpSerialization.OtlpSerialization, {
	traces: (data) => HttpBody.jsonUnsafe(scrubTraceData(data)),
	metrics: (data) => HttpBody.jsonUnsafe(data),
	// No log exporter is installed; a log record's body is free text.
	logs: () => HttpBody.jsonUnsafe({ resourceLogs: [] }),
})

/**
 * `MAPLE_TELEMETRY=off` mutes the CLI's own telemetry entirely. CI's native
 * probes set it: they induce failures on purpose — digest mismatches, crashed
 * retirements, adversarial registries — and every one landed in the production
 * errors hub as a `maple-cli` issue (hundreds of `deployment.environment=ci`
 * events a week nobody could act on). Ordinary CI use of the CLI stays on.
 */
const telemetryOff = Config.String("MAPLE_TELEMETRY").pipe(
	Config.map((value) => value === "off"),
	Config.withDefault(false),
)

const ingestKey = Config.Redacted("MAPLE_INGEST_KEY").pipe(
	Config.withDefault(Redacted.make(DEFAULT_INGEST_KEY)),
)

const makeTelemetryLayer = Effect.fnUntraced(function* (signals: "all" | "traces") {
	const endpoint = yield* resolveEndpoint
	const environment = yield* resolveEnvironment
	const key = yield* ingestKey
	const instanceId = yield* SecureRandom.make(SecureRandom.randomBytesUnsafe).uuidV4()
	const resource = {
		serviceName: "maple-cli",
		serviceVersion: MAPLE_VERSION,
		attributes: {
			...getAutoPlatformAttributes(),
			"maple.sdk.type": "server",
			"service.instance.id": instanceId,
			"service.namespace": "core",
			"deployment.environment": environment,
			"deployment.environment.name": environment,
			"vcs.repository.url.full": "https://github.com/MapleTechLabs/maple",
		},
	}
	const headers = { Authorization: `Bearer ${Redacted.value(key)}` }
	return Layer.mergeAll(
		OtlpTracer.layer({
			url: `${endpoint}/v1/traces`,
			resource,
			headers,
			compression: "gzip",
			shutdownTimeout: "3 seconds",
		}),
		signals === "traces"
			? Layer.empty
			: OtlpMetrics.layer({
					url: `${endpoint}/v1/metrics`,
					resource,
					headers,
					compression: "gzip",
					// `maple start` runs for days and its counters rarely move; exit still flushes.
					exportInterval: "60 seconds",
					shutdownTimeout: "3 seconds",
				}),
	).pipe(Layer.provide(ScrubbedSerialization), Layer.provide(FetchHttpClient.layer))
})

const telemetryLayer = (signals: "all" | "traces"): Layer.Layer<never> =>
	Layer.unwrap(
		Effect.gen(function* () {
			return (yield* telemetryOff) ? Layer.empty : yield* makeTelemetryLayer(signals)
		}).pipe(Effect.orElseSucceed(() => Layer.empty)),
	)

/**
 * OpenTelemetry layer for the CLI: traces and metrics about the CLI itself and,
 * under `maple start`, the server's request handling. Exported to
 * `https://ingest.maple.dev` by default (`MAPLE_ENDPOINT` /
 * `OTEL_EXPORTER_OTLP_ENDPOINT` redirect it, `MAPLE_INGEST_KEY` replaces the
 * key). Spans pass through the scrubber above; logs are not exported.
 */
export const TelemetryLayer: Layer.Layer<never> = telemetryLayer("all")

/**
 * Traces only, for the runtime `maple start` serves requests on. It runs inside `TelemetryLayer`,
 * which already exports the process's metrics; a second exporter would send each one twice.
 */
export const RequestTelemetryLayer: Layer.Layer<never> = telemetryLayer("traces")
