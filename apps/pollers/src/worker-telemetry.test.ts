import { assert, describe, it } from "@effect/vitest"
import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
import { workerTelemetryConfig } from "@maple/infra/worker-telemetry"
import { Effect, Exit, Layer, Option, Schema, Scope, Array as Arr, String as Str } from "effect"
import { env as workerEnv } from "../test/stubs/cloudflare-workers"
import { layerPollerTick } from "./scheduled"

const ExportedTraces = Schema.Struct({
	resourceSpans: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				resource: Schema.Struct({
					attributes: Schema.Array(
						Schema.Struct({
							key: Schema.String,
							value: Schema.Record(Schema.String, Schema.Unknown),
						}),
					),
				}),
				scopeSpans: Schema.Array(
					Schema.Struct({ spans: Schema.Array(Schema.Struct({ name: Schema.String })) }),
				),
			}),
		),
	),
})
const decodeExportedTraces = Schema.decodeUnknownSync(ExportedTraces)

interface RecordedRequest {
	readonly url: string
	readonly body: string | null
}

const stubFetch =
	(recorded: Array<RecordedRequest>): typeof globalThis.fetch =>
	async (input: string | URL | Request, init?: RequestInit) => {
		recorded.push({
			url: input instanceof Request ? input.url : String(input),
			body: typeof init?.body === "string" ? init.body : null,
		})
		return new Response("{}", { status: 200 })
	}

const telemetryEnv = { MAPLE_INGEST_KEY: "maple_sk_test", MAPLE_ENDPOINT: "http://ingest.test" }

const exportedTraces = (recorded: ReadonlyArray<RecordedRequest>) =>
	Arr.flatMap(
		Arr.filter(recorded, (request) => Str.endsWith("/v1/traces")(request.url)),
		(request: RecordedRequest) =>
			decodeExportedTraces(JSON.parse(request.body ?? "{}")).resourceSpans ?? [],
	)

describe("pollers through alchemy's Worker bridge", () => {
	it.effect("a tick's span reaches the export when the fire's scope closes", () =>
		Effect.gen(function* () {
			const recorded: Array<RecordedRequest> = []
			const realFetch = globalThis.fetch
			globalThis.fetch = stubFetch(recorded)
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					globalThis.fetch = realFetch
				}),
			)

			const fire = yield* Scope.make()
			const services = yield* Layer.buildWithScope(
				MapleCloudflareSDK.make(workerTelemetryConfig({ serviceName: "pollers" })).requestLayer.pipe(
					Layer.provide(Layer.succeed(MapleCloudflareSDK.WorkerEnvironment, telemetryEnv)),
				),
				fire,
			)
			yield* Effect.withSpan("pollers.vercel_tick")(Effect.void).pipe(
				Effect.provide(layerPollerTick("vercel", workerEnv)),
				Effect.provide(services),
			)
			const flushedBeforeClose = recorded.length
			yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
			yield* Scope.close(fire, Exit.void)

			assert.strictEqual(flushedBeforeClose, 0)
			const resources = exportedTraces(recorded)
			const spans = Arr.flatMap(resources, (resource) =>
				Arr.flatMap(resource.scopeSpans, (scope) => scope.spans),
			)
			assert.isTrue(Arr.some(spans, (span) => span.name === "pollers.vercel_tick"))
			const serviceName = Arr.findFirst(
				resources[0]?.resource.attributes ?? [],
				(attribute) => attribute.key === "service.name",
			).pipe(Option.map((attribute) => attribute.value))
			assert.deepStrictEqual(serviceName, Option.some({ stringValue: "pollers" }))
		}).pipe(Effect.scoped),
	)
})
