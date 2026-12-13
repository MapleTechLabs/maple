/**
 * Records each deploy in Maple without a CI step: wrap the stack's state store and each deploy's
 * resource graph, release and outcome reach the workspace's Deployments page.
 *
 * Writes go to the wrapped store untouched, so Maple is never in the deploy's path: a missing key,
 * an unreachable API or a refused record is a warning, never a failed deploy. What leaves the
 * process is the snapshot `@maple/domain/deployments` builds (identity and wiring, never props,
 * outputs or secrets) plus the CI run's commit, actor and URL. A run that created, updated or
 * replaced nothing (dev, plan, destroy, a no-change deploy, state commands) is not recorded.
 *
 * @example
 * ```typescript
 * export default Alchemy.Stack("shop", {
 *   providers: Cloudflare.providers(),
 *   state: Maple.recordDeploys(Cloudflare.state(), {
 *     environment: (stage) => (stage === "prd" ? "production" : undefined),
 *   }),
 * }, program)
 * ```
 */
import {
	type DeploymentOutcome,
	deploymentRecordBody,
	isSettledStatus,
	snapshotFitsCaps,
	snapshotFromAlchemyState,
} from "@maple/domain/deployments"
import { AlchemyContext } from "alchemy"
import * as State from "alchemy/State"
import {
	DateTime,
	Array as Arr,
	Clock,
	Config,
	Effect,
	Exit,
	Layer,
	Option,
	Record as Rec,
	Redacted,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { make as makeMapleApi, type MapleApiContract } from "./MapleApi"
import { DEFAULT_BASE_URL, MapleEnvironment } from "./MapleEnvironment"

export interface RecordDeploysOptions {
	/** `service.name` for resources that declare none, by FQN. Wins over a declared name. */
	readonly services?: Readonly<Record<string, string>>
	/** Expected revision per resource FQN for components built separately from the stack. */
	readonly releases?: Readonly<Record<string, string>>
	/** Scope verification to this maple.region resource attribute. */
	readonly region?: string | ((stage: string) => string | undefined)
	/**
	 * The deployment environment a stage runs as: one name for every recorded stage, or a function
	 * of the stage, e.g. `(stage) => (stage === "prd" ? "production" : undefined)`.
	 */
	readonly environment?: string | ((stage: string) => string | undefined)
	/** The release that shipped; defaults to CI's commit (`GITHUB_SHA`). */
	readonly release?: string
	/** Only these stages are recorded; every stage when omitted. */
	readonly stages?: ReadonlyArray<string>
}

interface Session {
	readonly stack: string
	readonly stage: string
	readonly store: State.StateService
	/** Wrote a live resource it created, updated or replaced: a destroy or `state rm` only deletes. */
	deployed: boolean
	destroyed: boolean
}

const DEPLOYING = new Set(["creating", "created", "updating", "updated", "replacing", "replaced"])
const READ_TIMEOUT = "30 seconds"
const POST_TIMEOUT = "15 seconds"

const nonEmptyRedactedEnv = (name: string) =>
	Config.option(Config.Redacted(name)).pipe(
		Config.map(Option.filter((v) => Str.trim(Redacted.value(v)) !== "")),
	)

/** The Maple API from `MAPLE_API_KEY` (or `MAPLE_API_TOKEN`) / `MAPLE_API_URL`; none when no key is set. */
const apiFromEnv: Effect.Effect<Option.Option<MapleApiContract>> = Effect.gen(function* () {
	const primary = yield* nonEmptyRedactedEnv("MAPLE_API_KEY")
	const apiKey = Option.isSome(primary) ? primary : yield* nonEmptyRedactedEnv("MAPLE_API_TOKEN")
	if (Option.isNone(apiKey)) {
		yield* Effect.logWarning("Maple: MAPLE_API_KEY is not set, so this deploy was not recorded")
		return Option.none()
	}
	const baseUrl = yield* Config.String("MAPLE_API_URL").pipe(Config.withDefault(DEFAULT_BASE_URL))
	const api = yield* makeMapleApi.pipe(
		Effect.provideService(MapleEnvironment, {
			baseUrl: Str.replace(/\/+$/, "")(baseUrl),
			apiKey: apiKey.value,
		}),
		// The stack's state layer gets no HttpClient, so the recorder brings its own.
		// @effect-diagnostics-next-line strictEffectProvide:off
		Effect.provide(FetchHttpClient.layer),
	)
	return Option.some(api)
}).pipe(Effect.orElseSucceed(() => Option.none()))

/** When the run opened the store and when it closed it, as epoch ms. */
interface RunTimes {
	readonly startedMs: number
	readonly finishedMs: number
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

const recordSession = (
	api: MapleApiContract,
	session: Session,
	failed: boolean,
	options: RecordDeploysOptions,
	env: Readonly<Record<string, string | undefined>>,
	times: RunTimes,
) =>
	Effect.gen(function* () {
		const { stack, stage, store } = session
		const state = yield* Effect.gen(function* () {
			const fqns = yield* store.list({ stack, stage })
			const rows = yield* Effect.forEach(fqns, (fqn) => store.get({ stack, stage, fqn }), {
				concurrency: 8,
			})
			return Rec.fromEntries(
				Arr.flatMap(Arr.zip(fqns, rows), ([fqn, row]) =>
					row === undefined ? [] : [[fqn, row] as const],
				),
			)
		}).pipe(Effect.timeout(READ_TIMEOUT))
		const built = snapshotFromAlchemyState(state, new Map(Rec.toEntries(options.services ?? {})), {
			releases: new Map(Rec.toEntries(options.releases ?? {})),
			region: typeof options.region === "function" ? options.region(stage) : options.region,
		})
		const tooLarge = !snapshotFitsCaps(built.snapshot)
		if (tooLarge)
			yield* Effect.logWarning(
				`Maple: the resource graph of ${stack}/${stage} is over Maple's size caps (resources, edges or 1 MB), so it is not sent`,
			)
		const { snapshot } = built
		// Rows were written but nothing in them was read: Alchemy's state shape has likely moved.
		if (
			Rec.size(state) > 0 &&
			snapshot.resources.length > 0 &&
			snapshot.edges.length === 0 &&
			Arr.every(snapshot.resources, (r) => r.service === undefined)
		)
			yield* Effect.logWarning(
				`Maple: read ${snapshot.resources.length} resources of ${stack}/${stage} but no binding or service name; this Alchemy version's state may not be fully understood`,
			)
		const unsettled = Arr.some(snapshot.resources, (r) => !isSettledStatus(r.status))
		const environment =
			typeof options.environment === "function" ? options.environment(stage) : options.environment
		const outcome: DeploymentOutcome = failed || unsettled ? "failed" : "succeeded"
		// No idempotency key: each post is its own deploy and is never retried, and a CI run's key
		// would merge two deploys of one stage in a job (a drift repair, then the deploy).
		const { idempotency_key: _runKey, ...body } = deploymentRecordBody({
			stack,
			stage,
			outcome,
			snapshot: snapshot.resources.length === 0 || tooLarge ? Option.none() : Option.some(snapshot),
			services: tooLarge
				? Arr.dedupe(
						Arr.flatMap(snapshot.resources, (r) => (r.service === undefined ? [] : [r.service])),
					)
				: [],
			release: Option.fromNullishOr(options.release),
			environment: Option.fromNullishOr(environment),
			idempotencyKey: Option.none(),
			env,
		})
		if (body.snapshot === undefined && (body.services ?? []).length === 0) {
			// Over a cap with no declared service there is nothing the endpoint accepts: say so.
			if (tooLarge)
				yield* Effect.logWarning(
					`Maple: the deploy of ${stack}/${stage} was not recorded: its graph is over the size caps and no resource declares a service; name one with the services option of recordDeploys`,
				)
			// Rows were written but none read as a resource: Alchemy's state shape has likely moved.
			else
				yield* Effect.logWarning(
					`Maple: the deploy of ${stack}/${stage} was not recorded: none of its ${Rec.size(state)} state rows read as a resource; this Alchemy version's state may not be understood`,
				)
			return
		}
		yield* api
			.post("/v2/deployments", {
				...body,
				started_at: iso(times.startedMs),
				finished_at: iso(times.finishedMs),
			})
			.pipe(Effect.timeout(POST_TIMEOUT))
		yield* Effect.logInfo(
			`Maple: recorded the ${outcome} deploy of ${stack}/${stage} (${snapshot.resources.length} resources)`,
		)
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.logWarning(
				`Maple: could not record the deploy of ${session.stack}/${session.stage}; the deploy itself is unaffected`,
				cause,
			),
		),
	)

/** {@link recordDeploys} with the API given, for tests and callers that build their own client. */
export const recordDeploysWith =
	(api: Effect.Effect<Option.Option<MapleApiContract>>, options: RecordDeploysOptions = {}) =>
	<R>(inner: Layer.Layer<State.State, never, R>): Layer.Layer<State.State, never, R> =>
		Layer.effect(
			State.State,
			Effect.gen(function* () {
				const innerStore = yield* State.State
				// `alchemy dev` runs against emulated resources: not a deploy.
				const alchemy = yield* Effect.serviceOption(AlchemyContext)
				// The State service is itself the Effect that opens the store.
				// @effect-diagnostics-next-line returnEffectInGen:off
				if (Option.isSome(alchemy) && alchemy.value.dev) return innerStore
				const sessions = new Map<string, Session>()
				// The store opens as the run starts, so this is when the deploy began.
				const startedMs = yield* Clock.currentTimeMillis
				const recordable = (stage: string) =>
					options.stages === undefined || Arr.contains(options.stages, stage)

				const finalize = (exit: Exit.Exit<unknown, unknown>) =>
					Effect.gen(function* () {
						const toRecord = Arr.filter(
							Arr.fromIterable(sessions.values()),
							(s) => s.deployed && !s.destroyed && recordable(s.stage),
						)
						if (toRecord.length === 0) return
						const finishedMs = yield* Clock.currentTimeMillis
						const client = yield* api
						// The client says why it is missing (`recordDeploys` names MAPLE_API_KEY).
						if (Option.isNone(client)) return
						const env = yield* Effect.sync(() => ({ ...process.env }))
						yield* Effect.forEach(
							toRecord,
							(s) =>
								recordSession(client.value, s, Exit.isFailure(exit), options, env, {
									startedMs,
									finishedMs,
								}),
							{ concurrency: 4, discard: true },
						)
					}).pipe(
						// Nothing here may fail the deploy, the client's construction included.
						Effect.catchCause((cause) =>
							Effect.logWarning(
								"Maple: could not record this deploy; the deploy itself is unaffected",
								cause,
							),
						),
					)
				// Each layer builds in its own child scope, forked in build order: the wrapped store's
				// scope (where a store such as Alchemy's S3 one holds its leases) closes after this one.
				yield* Effect.addFinalizer(finalize)

				const wrap = (store: State.StateService): State.StateService => {
					const session = (stack: string, stage: string): Session => {
						const key = `${stack}\u0000${stage}`
						const existing = sessions.get(key)
						if (existing !== undefined) return existing
						const created: Session = {
							stack,
							stage,
							store,
							deployed: false,
							destroyed: false,
						}
						sessions.set(key, created)
						return created
					}
					return {
						...store,
						set: (request) =>
							Effect.tap(store.set(request), () =>
								Effect.sync(() => {
									const s = session(request.stack, request.stage)
									const local =
										"providerMode" in request.value &&
										request.value.providerMode === "local"
									// A local-mode row (an emulated resource, or Alchemy cleaning one up) is not a deploy.
									if (
										"status" in request.value &&
										DEPLOYING.has(request.value.status) &&
										!local
									)
										s.deployed = true
								}),
							),
						delete: (request) =>
							Effect.tap(store.delete(request), () =>
								Effect.sync(() => void session(request.stack, request.stage)),
							),
						deleteStack: (request) =>
							Effect.tap(store.deleteStack(request), () =>
								Effect.sync(() => {
									for (const s of sessions.values())
										if (
											s.stack === request.stack &&
											(request.stage === undefined || s.stage === request.stage)
										)
											s.destroyed = true
								}),
							),
					}
				}
				// @effect-diagnostics-next-line returnEffectInGen:off
				return Effect.map(innerStore, wrap)
			}),
		).pipe(Layer.provide(inner))

/**
 * Wraps a stack's state store so each deploy is recorded in Maple, read from `MAPLE_API_KEY`
 * (scope `deployments:write`) and `MAPLE_API_URL`. Without a key it records nothing.
 */
export const recordDeploys = <R>(
	inner: Layer.Layer<State.State, never, R>,
	options: RecordDeploysOptions = {},
): Layer.Layer<State.State, never, R> => recordDeploysWith(apiFromEnv, options)(inner)
