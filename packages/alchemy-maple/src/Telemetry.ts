/**
 * Export a Cloudflare Worker's telemetry to Maple — the Maple SDK as alchemy
 * vendor sugar, the way `Axiom.Telemetry` wraps alchemy's built-in exporter.
 *
 * Compose it into the Worker's init `Effect.provide`. At deploy time it binds
 * the ingest key (as a secret), endpoint and environment onto the host; at
 * runtime the Worker bridge builds the SDK's Tracer + Logger into every event's
 * request scope — its own HTTP tracer records the server span with them — and
 * the SDK flushes when that scope closes, after the response.
 *
 * ```typescript
 * import * as Maple from "@maple-dev/alchemy/telemetry"
 * import { Ingest } from "./maple.ts" // yield* Maple.IngestKeys("ingest")
 *
 * export default Cloudflare.Worker(
 *   "api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     // ...
 *   }).pipe(Effect.provide(Maple.Telemetry({ serviceName: "api", ingestKey: Ingest }))),
 * )
 * ```
 *
 * Omit `ingestKey` when the host's env already carries `MAPLE_INGEST_KEY`, or
 * when `endpoint` is a local `maple start` or your own collector.
 */
import * as MapleCloudflareSDK from "@maple-dev/effect-sdk/cloudflare"
import { AlchemyContext } from "alchemy/AlchemyContext"
import * as Output from "alchemy/Output"
import { CurrentRuntimeContext, unpackEnvValue } from "alchemy/RuntimeContext"
import * as AlchemyTelemetry from "alchemy/Telemetry"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type { IngestKeys } from "./IngestKeys"
import type { Local } from "./Local"

// Alchemy's bundler folds this to `true` in a deployed bundle. Alchemy declares
// it in a module this file does not import, so the declaration is repeated
// here with the identical type.
declare global {
	var __ALCHEMY_RUNTIME__: boolean | undefined
}

/**
 * A resource passed to the layer: the module-scope declaration (an Effect that
 * resolves to the instance) or an already-yielded instance. `Req` is the declaration's provider set.
 */
export type ResourceInput<T, Req = unknown> = T | Effect.Effect<T, never, Req>

/** The SDK options the layer forwards unchanged; the bound ones are declared on {@link TelemetryProps}. */
export type TelemetrySdkOptions = Omit<MapleCloudflareSDK.Config, "ingestKey" | "endpoint" | "environment">

export interface TelemetryProps<Req = unknown, LocalReq = unknown> extends TelemetrySdkOptions {
	/** Shared Maple Local resource used only during `alchemy dev`; hosted settings remain deploy-only. */
	readonly local?: ResourceInput<Local, LocalReq> | undefined
	/**
	 * Bound onto the host as the `MAPLE_INGEST_KEY` secret: the org's
	 * {@link IngestKeys} resource (its private key is used), or a key in hand.
	 */
	readonly ingestKey?:
		| ResourceInput<IngestKeys, Req>
		| Redacted.Redacted
		| Output.Output<Redacted.Redacted>
		| undefined
	/** Bound as `MAPLE_ENDPOINT`. Default: the SDK's, `https://ingest.maple.dev`. */
	readonly endpoint?: string | Output.Output<string> | undefined
	/** Bound as `MAPLE_ENVIRONMENT` (`deployment.environment.name`). */
	readonly environment?: string | Output.Output<string> | undefined
}

const ingestKeyOutput = <Req>(
	ingestKey: NonNullable<TelemetryProps<Req>["ingestKey"]>,
): Effect.Effect<Output.Output<Redacted.Redacted>, never, Req> =>
	Effect.gen(function* () {
		if (Output.isOutput(ingestKey) || Redacted.isRedacted(ingestKey)) return Output.asOutput(ingestKey)
		// Declarations are yielded to instances (registering them on the Stack
		// if this host is the first to reference them), so the attribute
		// accessor below is a real Output.
		const keys = Effect.isEffect(ingestKey) ? yield* ingestKey : ingestKey
		return Output.asOutput(keys.privateKey)
	})

const BOUND_KEYS = ["MAPLE_INGEST_KEY", "MAPLE_ENDPOINT", "MAPLE_ENVIRONMENT", "MAPLE_SERVICE_NAME"] as const

/**
 * The env as the SDK must read it. A value bound through the runtime context
 * reaches the Worker packed: a `Redacted` as a secret whose text is a marker
 * (`{"_tag":"Redacted","value":…}`), other JSON-looking strings JSON-encoded.
 * Alchemy's own readers go through `unpackEnvValue`; the SDK reads the raw
 * env, so the keys this layer binds are unpacked for it here. A value set
 * directly in the env is not JSON and passes through untouched.
 */
export const unpackBoundEnv = (env: Record<string, unknown>): Record<string, unknown> => {
	const unpacked = { ...env }
	for (const key of BOUND_KEYS) {
		const raw = env[key]
		if (typeof raw !== "string") continue
		const value = unpackEnvValue<unknown>(raw)
		unpacked[key] = Redacted.isRedacted(value) ? Redacted.value(value) : value
	}
	return unpacked
}

/** The SDK's per-event layer, reading the env through {@link unpackBoundEnv}. */
const sdkRequestLayer = (telemetry: MapleCloudflareSDK.Telemetry) =>
	telemetry.requestLayer.pipe(
		Layer.provide(
			Layer.effect(
				MapleCloudflareSDK.WorkerEnvironment,
				Effect.map(MapleCloudflareSDK.WorkerEnvironment, unpackBoundEnv),
			),
		),
	)

export const Telemetry = <Req = never, LocalReq = never>(
	props: TelemetryProps<Req, LocalReq>,
): Layer.Layer<never> => {
	const { local, ingestKey, endpoint, environment, ...config } = props
	const telemetry = MapleCloudflareSDK.make(config)
	const bind = Layer.effectDiscard(
		Effect.gen(function* () {
			const rc = yield* CurrentRuntimeContext
			// Plan-time only: in the deployed bundle the bound values are already
			// in the env, and the SDK reads them from there.
			if (rc === undefined || globalThis.__ALCHEMY_RUNTIME__) return
			const context = yield* Effect.serviceOption(AlchemyContext)
			if (local !== undefined && Option.isSome(context) && context.value.dev) {
				// Local dev exports keylessly to the shared Maple Local server.
				const server = Effect.isEffect(local) ? yield* local : local
				yield* rc.set("MAPLE_ENDPOINT", Output.asOutput(server.endpoint))
			} else {
				if (ingestKey !== undefined) {
					const key = yield* ingestKeyOutput(ingestKey)
					yield* rc.set("MAPLE_INGEST_KEY", key)
				}
				if (endpoint !== undefined) yield* rc.set("MAPLE_ENDPOINT", Output.asOutput(endpoint))
			}
			if (environment !== undefined) yield* rc.set("MAPLE_ENVIRONMENT", Output.asOutput(environment))
			// Declarative only (the SDK takes the name from `config`): it puts the service name in the
			// Worker's state, so `maple deployments record` can join the resource to its telemetry.
			if (config.serviceName !== undefined)
				yield* rc.set("MAPLE_SERVICE_NAME", Output.asOutput(config.serviceName))
		}),
	)
	// SAFETY: the only requirement is the resource declaration's provider set,
	// which the Stack supplies to the init Effect at plan time — the same shape
	// alchemy's own `Axiom.Telemetry` returns.
	// oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- see SAFETY above
	return Layer.mergeAll(bind, AlchemyTelemetry.layer(sdkRequestLayer(telemetry))) as Layer.Layer<never>
}
