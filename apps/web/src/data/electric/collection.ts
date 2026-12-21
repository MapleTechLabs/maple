import type { Row, ShapeStreamOptions as SyncStreamOptions } from "@electric-sql/client"
import type { Collection } from "@tanstack/db"
import { BTreeIndex } from "@tanstack/db"
import type { ElectricCollectionUtils } from "@tanstack/electric-db-collection"
import { electricCollectionOptions } from "@tanstack/electric-db-collection"
import { createCollection as tanstackCreateCollection } from "@tanstack/db"
import {
	Number as Num,
	Array as Arr,
	Effect,
	Fiber,
	Random,
	Schema,
	String as Str,
	Struct,
	Option,
} from "effect"
import { convertDeleteHandler, convertUpdateHandler } from "./handlers"
import type { BackoffConfig, EffectElectricCollectionConfig } from "./types"

/** Returns void to stop syncing, or an object to continue with modified params/headers. */
type OnErrorHandler = NonNullable<SyncStreamOptions<unknown>["onError"]>

/**
 * Default backoff configuration.
 *
 * `maxRetries` is deliberately FINITE. An unreachable sync endpoint (down,
 * misconfigured `VITE_ELECTRIC_SYNC_URL`, corporate proxy) fails every shape
 * fetch, and an unlimited budget turns that into a request loop that never ends
 * and never tells anyone: the collection stays in `loading`, so the page renders
 * a skeleton forever while the browser keeps dialling. Ten attempts spans
 * ~1s+2s+4s+8s+16s+30s×4 ≈ 2.5 minutes of real recovery time — long enough to
 * ride out a redeploy or a laptop waking from sleep — after which the stream
 * stops and `collection:sync-failed` hands the app a definitive failure it can
 * render (and offer a retry for) instead of an infinite spinner.
 */
const DEFAULT_BACKOFF_CONFIG: Required<BackoffConfig> = {
	initialDelayMs: 1000,
	maxDelayMs: 30000,
	multiplier: 2,
	maxRetries: 10,
	jitter: true,
	resetTimeoutMs: 60000,
}

/**
 * Custom event name announcing that a shape stream has stopped retrying for
 * good — its backoff budget is spent and nothing further will be fetched until
 * the collection is recreated, so the app can render a real error state with a
 * retry affordance instead of a skeleton that never resolves.
 */
export const COLLECTION_SYNC_FAILED_EVENT = "collection:sync-failed"

export type SyncFailedReason = "auth_error" | "client_error" | "schema_validation" | "max_retries"

export interface SyncFailedDetail {
	readonly collectionId: string | undefined
	readonly reason: SyncFailedReason
	readonly status?: number | undefined
	readonly errorName?: string | undefined
}

/** Announces a terminally stopped stream (see {@link COLLECTION_SYNC_FAILED_EVENT}). */
function dispatchSyncFailed(
	collectionId: string | undefined,
	info: Omit<SyncFailedDetail, "collectionId">,
): void {
	if (typeof window !== "undefined") {
		const detail: SyncFailedDetail = { collectionId, ...info }
		window.dispatchEvent(new CustomEvent(COLLECTION_SYNC_FAILED_EVENT, { detail }))
	}
}

class UserOnErrorFailure extends Schema.TaggedError<UserOnErrorFailure>()(
	"@maple/effect-db/UserOnErrorFailure",
	{ cause: Schema.Defect() },
) {}

type BackoffRuntime = {
	readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, unknown>
	readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
}

function logVia(
	runtime: BackoffRuntime,
	log: Effect.Effect<void>,
	annotations: Record<string, unknown>,
): void {
	runtime.runFork(log.pipe(Effect.annotateLogs(annotations)))
}

/** Where a stream's retry budget stands. `Stopped` (budget spent) is terminal. */
type BackoffState =
	| { readonly _tag: "Retrying"; readonly retryCount: number; readonly delayMs: number }
	| { readonly _tag: "Stopped" }

/** A stream's backoff: the onError handler, and the hooks its fetch client calls. */
export interface SyncBackoff {
	readonly onError: OnErrorHandler
	/** An ok response's body was read in full; it still has to be parsed and applied. */
	readonly onResponseRead: () => void
	/** The client began reading a later body, so it applied the response read before it. */
	readonly onResponseStarted: () => void
	/** An ok response's body read rejected mid-stream; drop any unredeemed credit. */
	readonly onResponseFailed: () => void
	/** The client sent a request (a retry, the next poll, or a prefetch). */
	readonly onRequest: () => void
	/** Cancels pending timers and in-flight backoff sleeps when a collection is cleaned up. */
	readonly dispose: () => void
}

/**
 * Creates an onError handler with exponential backoff. A processed response restores the
 * budget, so a stream that recovers between intermittent errors never runs it out.
 */
export function createSyncBackoff(
	collectionId: string | undefined,
	backoffConfig: Required<BackoffConfig>,
	runtime: BackoffRuntime,
	userOnError?: OnErrorHandler,
): SyncBackoff {
	const initial: BackoffState = { _tag: "Retrying", retryCount: 0, delayMs: backoffConfig.initialDelayMs }
	let state: BackoffState = initial
	let resetTimeout: ReturnType<typeof setTimeout> | null = null
	const pendingSleeps = new Set<Fiber.Fiber<void, unknown>>()
	// Credit for the last fully read ok body. Invariants:
	// - "read": its parse or apply may still fail, so an onError now discards the credit
	//   (malformed 200s keep counting and stop at maxRetries).
	// - "requested": the client sent a request since, so it processed that body; an onError now
	//   is a transport failure and restores the budget before counting itself.
	// - Starting the next body redeems the credit too, which covers prefetched chunks that
	//   skip the wrapper. Subset snapshots never touch it, and Stopped stays terminal.
	let credit: "none" | "read" | "requested" = "none"

	// Read through a call: another onError may change `state` across an await.
	const current = (): BackoffState => state
	const cancelReset = () => {
		if (resetTimeout !== null) clearTimeout(resetTimeout)
		resetTimeout = null
	}
	const cancelPendingSleeps = () => {
		for (const fiber of pendingSleeps) {
			runtime.runFork(Fiber.interrupt(fiber))
		}
		pendingSleeps.clear()
	}
	const scheduleReset = () => {
		cancelReset()
		// @effect-diagnostics-next-line globalTimers:off -- the sync client's callback API, outside Effect
		resetTimeout = setTimeout(() => {
			resetTimeout = null
			if (state._tag === "Retrying") state = initial
		}, backoffConfig.resetTimeoutMs)
	}
	// Terminal: a reset scheduled by an earlier retry must not revive a stopped stream.
	const stop = () => {
		state = { _tag: "Stopped" }
		cancelReset()
		cancelPendingSleeps()
	}

	const onResponseRead = () => {
		credit = "read"
	}
	const onResponseFailed = () => {
		credit = "none"
	}
	const onRequest = () => {
		if (credit === "read") credit = "requested"
	}

	// Stopped stays terminal; a Retrying stream whose last response was processed starts over.
	const redeem = () => {
		credit = "none"
		if (state._tag !== "Retrying" || state === initial) return
		state = initial
		cancelReset()
	}
	const onResponseStarted = () => {
		if (credit !== "none") redeem()
	}

	const onError: OnErrorHandler = async (error) => {
		if (credit === "requested") redeem()
		credit = "none"
		if (state._tag === "Stopped") return
		const retryCount = Num.increment(state.retryCount)
		state = { ...state, retryCount }

		// A 400/401/403/404 or a schema mismatch (a pre-deploy shape) will not heal
		// by retrying, so stop and report the failure for the app to recover by recreating.
		const errorStatus = (error as { status?: number })?.status
		if (errorStatus === 401 || errorStatus === 403 || errorStatus === 400 || errorStatus === 404) {
			const reason: SyncFailedReason =
				errorStatus === 401 || errorStatus === 403 ? "auth_error" : "client_error"
			logVia(runtime, Effect.logWarning(`Non-retryable HTTP error (${errorStatus}), stopping sync`), {
				collectionId,
				status: errorStatus,
				reason,
			})
			stop()
			dispatchSyncFailed(collectionId, { reason, status: errorStatus })
			return
		}

		const errorName = error?.name || (error as { _tag?: string })?._tag
		if (errorName === "SchemaValidationError") {
			logVia(runtime, Effect.logWarning("Schema validation error, stopping sync"), {
				collectionId,
				errorName,
			})
			stop()
			dispatchSyncFailed(collectionId, { reason: "schema_validation", errorName })
			return
		}

		if (retryCount > backoffConfig.maxRetries) {
			stop()
			logVia(runtime, Effect.logError("Max retries exceeded, stopping sync"), {
				collectionId,
				maxRetries: backoffConfig.maxRetries,
				retryCount,
				cause: error,
			})
			// Terminal: nothing will refetch this shape until the collection is
			// recreated, so tell the app rather than leaving it on a skeleton.
			dispatchSyncFailed(collectionId, { reason: "max_retries", status: errorStatus })
			return
		}

		const baseDelay = state.delayMs
		const delay = backoffConfig.jitter
			? await runtime.runPromise(
					Effect.map(Random.next, (r) => Num.multiply(baseDelay, Num.sum(0.5, r))),
				)
			: baseDelay

		logVia(runtime, Effect.logWarning("Connection error, retrying"), {
			collectionId,
			delayMs: Num.round(delay, 0),
			retryCount,
			maxRetries:
				backoffConfig.maxRetries === Number.POSITIVE_INFINITY ? "∞" : backoffConfig.maxRetries,
			cause: error,
		})

		const sleepFiber = runtime.runFork(Effect.sleep(delay))
		pendingSleeps.add(sleepFiber)
		await runtime.runPromise(Fiber.await(sleepFiber))
		pendingSleeps.delete(sleepFiber)

		// Another error or disposal may have stopped the stream during the sleep; read fresh state.
		const afterSleep = current()
		if (afterSleep._tag === "Stopped") return
		const delayMs = Num.ReducerMin.combine(
			Num.multiply(afterSleep.delayMs, backoffConfig.multiplier),
			backoffConfig.maxDelayMs,
		)
		state = { ...afterSleep, delayMs }
		scheduleReset()

		if (userOnError) {
			const result = await runtime.runPromise(
				Effect.tryPromise({
					try: () => Promise.resolve(userOnError(error)),
					catch: (cause) => new UserOnErrorFailure({ cause }),
				}).pipe(
					Effect.catch((userError) =>
						Effect.logWarning("User onError handler threw during sync retry").pipe(
							Effect.annotateLogs({ collectionId, cause: userError.cause }),
							Effect.as(undefined),
						),
					),
				),
			)
			if (result !== undefined) {
				return result
			}
		}

		return {}
	}

	return { onError, onResponseRead, onResponseStarted, onResponseFailed, onRequest, dispose: stop }
}

/** Only a query parameter named `subset__*` marks a snapshot, not the text in a table name or filter. */
const hasSubsetParam = (url: string): boolean =>
	Option.match(Option.liftThrowable(() => new URL(url, "http://localhost"))(), {
		onNone: () => false,
		onSome: (parsed) =>
			Arr.some(Arr.fromIterable(parsed.searchParams.keys()), Str.startsWith("subset__")),
	})

/**
 * Wraps a fetch to report when the client starts reading an ok body and when it has read all of it.
 * Prefetched chunks skip the wrapper when consumed, so the body read, not the request, marks progress.
 */
export function fetchReportingProgress(
	fetchClient: typeof fetch,
	backoff: Pick<SyncBackoff, "onResponseStarted" | "onResponseRead" | "onRequest"> &
		Partial<Pick<SyncBackoff, "onResponseFailed">>,
): typeof fetch {
	return (input, init) => {
		// Subset snapshots (GET with subset__ params, or POST) run beside the stream loop, which only
		// sends GETs, so their requests and reads say nothing about it.
		const method = init?.method ?? (input instanceof Request ? input.method : "GET")
		const url = input instanceof Request ? input.url : String(input)
		const snapshot = Str.toUpperCase(method) !== "GET" || hasSubsetParam(url)
		if (!snapshot) backoff.onRequest()
		return fetchClient(input, init).then((response) => {
			if (!response.ok || snapshot) return response
			// A bodyless ok (a live 204) has nothing to parse, so it is read and processed at once.
			if (response.body === null) {
				backoff.onResponseStarted()
				backoff.onResponseRead()
				return response
			}
			const reader = response.body.getReader()
			let started = false
			// highWaterMark 0: pull runs only when the client reads, never ahead of it.
			const reported = new ReadableStream<Uint8Array>(
				{
					pull: (controller) => {
						if (!started) backoff.onResponseStarted()
						started = true
						return reader.read().then(
							(chunk) => {
								if (!chunk.done) return controller.enqueue(chunk.value)
								controller.close()
								backoff.onResponseRead()
							},
							(error: unknown) => {
								backoff.onResponseFailed?.()
								return Promise.reject(error)
							},
						)
					},
					cancel: (reason) => reader.cancel(reason),
				},
				{ highWaterMark: 0 },
			)
			return new Response(reported, response)
		})
	}
}

type EffectCollection<T extends Row<unknown>> = Collection<T> & {
	utils: ElectricCollectionUtils
}

export function createEffectCollection<A extends Row<unknown>, R>(
	config: EffectElectricCollectionConfig<A, R>,
): EffectCollection<A>
// Electric and TanStack infer rows through different conditional types. Keep
// the row type on the public signature and erase it only at this boundary.
export function createEffectCollection<R>(config: EffectElectricCollectionConfig<Row<unknown>, R>) {
	const schema = Schema.toStandardSchemaV1(config.schema)
	const promiseOnUpdate = convertUpdateHandler(config.onUpdate, config.runtime)
	const promiseOnDelete = convertDeleteHandler(config.onDelete, config.runtime)
	const backoffEnabled = config.backoff !== false
	const backoffConfig: Required<BackoffConfig> = backoffEnabled
		? { ...DEFAULT_BACKOFF_CONFIG, ...(typeof config.backoff === "object" ? config.backoff : undefined) }
		: DEFAULT_BACKOFF_CONFIG

	const backoff = backoffEnabled
		? createSyncBackoff(config.id, backoffConfig, config.runtime, config.shapeOptions.onError)
		: undefined
	const modifiedSyncOptions = backoff
		? {
				...config.shapeOptions,
				onError: backoff.onError,
				fetchClient: fetchReportingProgress(
					config.shapeOptions.fetchClient ??
						// @effect-diagnostics-next-line globalFetch:off -- the sync client takes a plain fetch function
						((input, init) => globalThis.fetch(input, init)),
					backoff,
				),
			}
		: config.shapeOptions

	// The Effect handlers are replaced by their Promise forms below, never passed through.
	const electricConfig = {
		autoIndex: "eager" as const,
		defaultIndexType: BTreeIndex,
		...Struct.omit(config, ["schema", "runtime", "backoff", "onUpdate", "onDelete"]),
		shapeOptions: modifiedSyncOptions,
		...Option.match(Option.fromUndefinedOr(promiseOnUpdate), {
			onNone: () => undefined,
			onSome: (promiseOnUpdate) => ({ onUpdate: promiseOnUpdate }),
		}),
		...Option.match(Option.fromUndefinedOr(promiseOnDelete), {
			onNone: () => undefined,
			onSome: (promiseOnDelete) => ({ onDelete: promiseOnDelete }),
		}),
	}

	const options = electricCollectionOptions<typeof schema>({ ...electricConfig, schema })
	const collection = tanstackCreateCollection(options)
	if (backoff !== undefined) {
		collection.on("status:change", (event) => {
			if (event.status === "cleaned-up") backoff.dispose()
		})
	}
	return collection
}
