/**
 * Shared Cloudflare Effect Cluster helpers: region storage jurisdiction resolution and
 * authenticated Worker-to-Worker trigger dispatch over private Cloudflare Service Bindings.
 */
import { Array as Arr, Config, Effect, Option, Schema } from "effect"
import { HttpClientRequest, HttpServerResponse } from "effect/http"
import { MapleRegion, REGION_INFRA } from "../region.ts"
import { authorizeWebSelfHop, dispatchSelfHop, readBoundedFailureBody, SelfHopRefused } from "./self-hop.ts"
import { workerEnvLayer } from "./worker-runtime.ts"

/** Internal route every Cluster-hosting Worker mounts for authenticated cross-worker wakes. */
export const CLUSTER_TRIGGER_PATH = "/internal/cluster/trigger"

export const POLLERS_CLUSTER_BINDING = "POLLERS_WORKER"
export const POLLERS_CLUSTER_SECRET = "POLLERS_CLUSTER_SECRET"

export const ALERTING_CLUSTER_BINDING = "ALERTING_WORKER"
export const ALERTING_CLUSTER_SECRET = "ALERTING_CLUSTER_SECRET"

export const ORG_ERASER_CLUSTER_BINDING = "ORG_ERASER_WORKER"
export const ORG_ERASER_CLUSTER_SECRET = "ORG_ERASER_CLUSTER_SECRET"

declare global {
	var __ALCHEMY_RUNTIME__: boolean | undefined
}

/**
 * Resolves the Durable Object storage jurisdiction (`"eu"` or `undefined`) for the Worker's region.
 * Returns `undefined` at plan time so deploy evaluation never touches runtime env.
 */
export const clusterJurisdictionFor = (env: Record<string, unknown>) =>
	globalThis.__ALCHEMY_RUNTIME__
		? Config.schema(MapleRegion, "MAPLE_REGION").pipe(
				Effect.map((region) => REGION_INFRA[region].storageJurisdiction),
				// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Worker config boundary
				Effect.provide(workerEnvLayer(env)),
				// oxlint-disable-next-line maple/no-effect-or-die -- invalid region must never create unrestricted objects
				Effect.orDie,
			)
		: Effect.undefined

export class ClusterTriggerRefused extends Schema.TaggedError<ClusterTriggerRefused>()(
	"@maple/infra/ClusterTriggerRefused",
	{
		message: Schema.String,
		status: Schema.Literals([400, 401, 404]),
	},
) {}

/**
 * Sends a typed cluster wake payload to another Worker over a private Cloudflare Service Binding.
 * Best-effort: logs and returns cleanly if the binding/token is absent or the wake fails, so a
 * caller's database commit or HTTP response is never aborted by a wake hiccup.
 */
export const dispatchClusterTrigger = <A, I>(options: {
	readonly env: Record<string, unknown>
	readonly bindingName: string
	readonly secretName: string
	readonly host: string
	readonly schema: Schema.Codec<A, I>
	readonly payload: A
}): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const encoded = yield* Schema.encodeEffect(options.schema)(options.payload).pipe(
			Effect.mapError((error) => `encode failed: ${String(error)}`),
		)
		const request = HttpClientRequest.bodyJsonUnsafe(
			HttpClientRequest.post(`https://${options.host}${CLUSTER_TRIGGER_PATH}`),
			encoded,
		)
		const response = yield* dispatchSelfHop({
			env: options.env,
			bindingName: options.bindingName,
			secretName: options.secretName,
			request,
			refusedStatuses: [400, 401, 404],
		}).pipe(
			Effect.catchTags({
				"@maple/infra/SelfHopUnavailable": (error) =>
					Effect.logWarning("Cluster trigger unavailable").pipe(
						Effect.annotateLogs({
							"maple.cluster.binding": options.bindingName,
							"maple.cluster.reason": error.reason,
						}),
						Effect.as(undefined),
					),
				"@maple/infra/SelfHopTransportError": (error) =>
					Effect.logWarning("Cluster trigger transport failed").pipe(
						Effect.annotateLogs({
							"maple.cluster.binding": options.bindingName,
							"maple.cluster.failure": error.failure,
						}),
						Effect.as(undefined),
					),
			}),
		)
		if (response === undefined) return false
		if (response.status === 204 || response.status === 202) return true
		const body = yield* readBoundedFailureBody(response)
		yield* Effect.logWarning("Cluster trigger returned unexpected status").pipe(
			Effect.annotateLogs({
				"maple.cluster.binding": options.bindingName,
				"http.response.status_code": response.status,
				...(body === "" ? undefined : { "maple.cluster.body": body }),
			}),
		)
		return false
	}).pipe(
		Effect.catch((reason) =>
			Effect.logWarning("Cluster trigger failed before send").pipe(
				Effect.annotateLogs({
					"maple.cluster.binding": options.bindingName,
					"maple.cluster.reason": String(reason),
				}),
				Effect.as(false),
			),
		),
		Effect.withSpan("cluster.trigger.dispatch", {
			attributes: {
				"maple.cluster.binding": options.bindingName,
				"maple.cluster.host": options.host,
				...(typeof options.payload === "object" &&
				options.payload !== null &&
				"_tag" in options.payload &&
				typeof options.payload._tag === "string"
					? { "maple.cluster.trigger_tag": options.payload._tag }
					: undefined),
			},
		}),
	)

/**
 * Authenticates and decodes a `POST /internal/cluster/trigger` request on a Cluster host Worker.
 * Refuses internet traffic (`cf-connecting-ip`) with 404 and bad bearers with 401.
 */
export const authorizeClusterTrigger = <A, I>(
	request: Request,
	env: Record<string, unknown>,
	secretName: string,
	schema: Schema.Codec<A, I>,
): Effect.Effect<A, ClusterTriggerRefused> =>
	Effect.gen(function* () {
		yield* authorizeWebSelfHop(request, {
			env,
			secretName,
			expectedMethod: "POST",
			expectedPath: CLUSTER_TRIGGER_PATH,
		}).pipe(
			Effect.catchTag("@maple/infra/SelfHopRefused", (refused: SelfHopRefused) =>
				Effect.fail(
					new ClusterTriggerRefused({
						message: refused.message,
						status: refused.status,
					}),
				),
			),
		)
		const raw = yield* Effect.tryPromise({
			try: () => request.json(),
			catch: () =>
				new ClusterTriggerRefused({
					message: "Invalid JSON cluster trigger body",
					status: 400,
				}),
		})
		return yield* Schema.decodeUnknownEffect(schema)(raw).pipe(
			Effect.mapError(
				() =>
					new ClusterTriggerRefused({
						message: "Cluster trigger payload did not match schema",
						status: 400,
					}),
			),
		)
	})

const isTruthyEnvFlag = (value: Option.Option<string>): boolean =>
	Option.contains(value, "1") || Option.contains(value, "true")

/**
 * Gates background Cluster work and crons to `MAPLE_ENVIRONMENT=production` (or any explicit
 * non-prod override flag). Shared across `alerting`, `pollers`, and `org-eraser`.
 */
export const productionGateFor = (
	env: Record<string, unknown>,
	allowNonProdEnvKeys: ReadonlyArray<string> = [],
) =>
	Config.all({
		environment: Config.option(Config.String("MAPLE_ENVIRONMENT")),
		overrides: Config.all(Arr.map(allowNonProdEnvKeys, (key) => Config.option(Config.String(key)))),
	}).pipe(
		Effect.map(({ environment, overrides }) => ({
			environment,
			enabled: Option.contains(environment, "production") || Arr.some(overrides, isTruthyEnvFlag),
		})),
		Effect.orElseSucceed(() => ({ environment: Option.none<string>(), enabled: false })),
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- Worker config boundary
		Effect.provide(workerEnvLayer(env)),
	)

/**
 * Shared handler for `POST /internal/cluster/trigger` on Cluster host Workers.
 * Returns `202` when accepted (or gated off on non-prod) and `503` when dispatch fails.
 */
export const handleClusterTriggerRequest = <A, I, E, R>(options: {
	readonly request: Request
	readonly env: Record<string, unknown>
	readonly secretName: string
	readonly schema: Schema.Codec<A, I>
	readonly enabled: (trigger: A) => Effect.Effect<boolean>
	readonly onTrigger: (trigger: A) => Effect.Effect<boolean, E, R>
}): Effect.Effect<HttpServerResponse.HttpServerResponse, ClusterTriggerRefused | E, R> =>
	Effect.gen(function* () {
		const trigger = yield* authorizeClusterTrigger(
			options.request,
			options.env,
			options.secretName,
			options.schema,
		)
		if (yield* options.enabled(trigger)) {
			const accepted = yield* options.onTrigger(trigger)
			if (!accepted) return HttpServerResponse.empty({ status: 503 })
		}
		return HttpServerResponse.empty({ status: 202 })
	})
