import type { Row, ShapeStreamOptions as SyncStreamOptions } from "@electric-sql/client"
import type { StandardSchemaV1 } from "effect/StandardSchema"
import type { Collection, CollectionConfig } from "@tanstack/db"
import { BTreeIndex } from "@tanstack/db"
import type { ElectricCollectionUtils, Txid } from "@tanstack/electric-db-collection"
import { electricCollectionOptions } from "@tanstack/electric-db-collection"
import { createCollection as tanstackCreateCollection } from "@tanstack/db"
import {
	Number as Num,
	Array as Arr,
	Effect,
	type ManagedRuntime,
	Random,
	Schema,
	String as Str,
	Struct,
	Option,
} from "effect"
import { AwaitTxIdError, InvalidTxIdError, TxIdTimeoutError } from "./errors"
import { convertDeleteHandler, convertInsertHandler, convertUpdateHandler } from "./handlers"
import type { BackoffConfig, EffectElectricCollectionConfig } from "./types"

export type { CollectionStatus } from "@tanstack/db"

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

/** Announces a terminally stopped stream (see {@link COLLECTION_SYNC_FAILED_EVENT}). */
function dispatchSyncFailed(collectionId: string | undefined): void {
	if (typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent(COLLECTION_SYNC_FAILED_EVENT, { detail: { collectionId } }))
	}
}

/**
 * Run a fire-and-forget structured log Effect. Prefers the caller's runtime so
 * logs flow through Maple's tracer/log pipeline; when the `runtime`-less
 * `createEffectCollection` overload is used, falls back to Effect's default
 * runtime (`Effect.runFork`) rather than a raw `console.*` so the log stays a
 * structured, exportable Effect log instead of an untraced console write.
 */
function logVia(
	runtime: ManagedRuntime.ManagedRuntime<unknown, unknown> | undefined,
	log: Effect.Effect<void>,
	annotations: Record<string, unknown>,
): void {
	const annotatedLog = log.pipe(Effect.annotateLogs(annotations))
	if (runtime) {
		runtime.runFork(annotatedLog)
		return
	}
	Effect.runFork(annotatedLog)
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
	/** The client sent a request (a retry, the next poll, or a prefetch). */
	readonly onRequest: () => void
}

/**
 * Creates an onError handler with exponential backoff. A processed response restores the
 * budget, so a stream that recovers between intermittent errors never runs it out.
 */
export function createSyncBackoff(
	collectionId: string | undefined,
	backoffConfig: Required<BackoffConfig>,
	runtime: ManagedRuntime.ManagedRuntime<unknown, unknown> | undefined,
	userOnError?: OnErrorHandler,
): SyncBackoff {
	const initial: BackoffState = { _tag: "Retrying", retryCount: 0, delayMs: backoffConfig.initialDelayMs }
	let state: BackoffState = initial
	let resetTimeout: ReturnType<typeof setTimeout> | null = null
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
	}

	const onResponseRead = () => {
		credit = "read"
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

		// A 401 (stale stream token) or a schema mismatch (a pre-deploy shape) will not heal
		// by retrying, so stop and report the failure for the app to recover by recreating.
		const errorStatus = (error as { status?: number })?.status
		if (errorStatus === 401) {
			logVia(runtime, Effect.logWarning("Authentication error (401), stopping sync"), {
				collectionId,
				status: 401,
			})
			stop()
			dispatchSyncFailed(collectionId)
			return
		}

		const errorName = error?.name || (error as { _tag?: string })?._tag
		if (errorName === "SchemaValidationError") {
			logVia(runtime, Effect.logWarning("Schema validation error, stopping sync"), {
				collectionId,
				errorName,
			})
			stop()
			dispatchSyncFailed(collectionId)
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
			dispatchSyncFailed(collectionId)
			return
		}

		const baseDelay = state.delayMs
		const delay = backoffConfig.jitter
			? await Effect.runPromise(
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

		await Effect.runPromise(Effect.sleep(delay))

		// Another error may have stopped the stream during the sleep.
		if (current()._tag === "Stopped") return
		const delayMs = Num.ReducerMin.combine(
			Num.multiply(state.delayMs, backoffConfig.multiplier),
			backoffConfig.maxDelayMs,
		)
		state = { ...state, delayMs }
		scheduleReset()

		if (userOnError) {
			const result = await userOnError(error)
			if (result !== undefined) {
				return result
			}
		}

		return {}
	}

	return { onError, onResponseRead, onResponseStarted, onRequest }
}

/** Only a query parameter named `subset__*` marks a snapshot, not the text in a table name or filter. */
const hasSubsetParam = (url: string): boolean =>
	Arr.some(
		Arr.fromIterable(new URL(url, "http://localhost").searchParams.keys()),
		Str.startsWith("subset__"),
	)

/**
 * Wraps a fetch to report when the client starts reading an ok body and when it has read all of it.
 * Prefetched chunks skip the wrapper when consumed, so the body read, not the request, marks progress.
 */
export function fetchReportingProgress(
	fetchClient: typeof fetch,
	backoff: Pick<SyncBackoff, "onResponseStarted" | "onResponseRead" | "onRequest">,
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
						return reader.read().then((chunk) => {
							if (!chunk.done) return controller.enqueue(chunk.value)
							controller.close()
							backoff.onResponseRead()
						})
					},
					cancel: (reason) => reader.cancel(reason),
				},
				{ highWaterMark: 0 },
			)
			return new Response(reported, response)
		})
	}
}

type InferSchemaOutput<T> = T extends StandardSchemaV1
	? StandardSchemaV1.InferOutput<T> extends Row<unknown>
		? StandardSchemaV1.InferOutput<T>
		: Record<string, unknown>
	: Record<string, unknown>

export interface EffectElectricCollectionUtils extends ElectricCollectionUtils {
	/** Waits for a transaction to reach this collection. */
	readonly awaitTxIdEffect: (
		txid: Txid,
		timeout?: number,
	) => Effect.Effect<boolean, TxIdTimeoutError | InvalidTxIdError | AwaitTxIdError>
}

/* oxlint-disable typescript/no-explicit-any -- overload implementation bridges generic StandardSchema/TanStack variance */
type AnyEffectElectricCollectionConfig =
	| (EffectElectricCollectionConfig<any, any, any, any, any> & {
			runtime: ManagedRuntime.ManagedRuntime<any, unknown>
	  })
	| (EffectElectricCollectionConfig<any, any, any, any> & { runtime?: never })
/* oxlint-enable typescript/no-explicit-any */

export function effectElectricCollectionOptions<T extends StandardSchemaV1, R>(
	config: EffectElectricCollectionConfig<
		InferSchemaOutput<T>,
		string | number,
		T,
		Record<string, never>,
		R
	> & {
		schema: T
		runtime: ManagedRuntime.ManagedRuntime<R, unknown>
	},
): CollectionConfig<InferSchemaOutput<T>, string | number, T> & {
	id?: string
	utils: EffectElectricCollectionUtils
	schema: T
}

export function effectElectricCollectionOptions<T extends StandardSchemaV1>(
	config: EffectElectricCollectionConfig<InferSchemaOutput<T>, string | number, T> & {
		schema: T
		runtime?: never
	},
): CollectionConfig<InferSchemaOutput<T>, string | number, T> & {
	id?: string
	utils: EffectElectricCollectionUtils
	schema: T
}

export function effectElectricCollectionOptions<T extends Row<unknown>, R>(
	config: EffectElectricCollectionConfig<T, string | number, never, Record<string, never>, R> & {
		schema?: never
		runtime: ManagedRuntime.ManagedRuntime<R, unknown>
	},
): CollectionConfig<T> & {
	id?: string
	utils: EffectElectricCollectionUtils
	schema?: never
}

export function effectElectricCollectionOptions<T extends Row<unknown>>(
	config: EffectElectricCollectionConfig<T> & {
		schema?: never
		runtime?: never
	},
): CollectionConfig<T> & {
	id?: string
	utils: EffectElectricCollectionUtils
	schema?: never
}

/* oxlint-disable typescript/no-explicit-any -- overload implementation signature for the 4 typed overloads above */
export function effectElectricCollectionOptions(config: AnyEffectElectricCollectionConfig): CollectionConfig<
	any,
	string | number,
	any,
	any
> & {
	id?: string
	utils: EffectElectricCollectionUtils
	schema?: any
} {
	/* oxlint-enable typescript/no-explicit-any */
	const promiseOnInsert = config.runtime
		? convertInsertHandler(config.onInsert, config.runtime)
		: convertInsertHandler(config.onInsert)
	const promiseOnUpdate = config.runtime
		? convertUpdateHandler(config.onUpdate, config.runtime)
		: convertUpdateHandler(config.onUpdate)
	const promiseOnDelete = config.runtime
		? convertDeleteHandler(config.onDelete, config.runtime)
		: convertDeleteHandler(config.onDelete)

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
		...Struct.omit(config, ["schema", "onInsert", "onUpdate", "onDelete"]),
		shapeOptions: modifiedSyncOptions,
		...Option.match(Option.fromUndefinedOr(promiseOnInsert), {
			onNone: () => undefined,
			onSome: (promiseOnInsert) => ({ onInsert: promiseOnInsert }),
		}),
		...Option.match(Option.fromUndefinedOr(promiseOnUpdate), {
			onNone: () => undefined,
			onSome: (promiseOnUpdate) => ({ onUpdate: promiseOnUpdate }),
		}),
		...Option.match(Option.fromUndefinedOr(promiseOnDelete), {
			onNone: () => undefined,
			onSome: (promiseOnDelete) => ({ onDelete: promiseOnDelete }),
		}),
	}
	const standardConfig =
		config.schema === undefined
			? electricCollectionOptions(electricConfig)
			: electricCollectionOptions({ ...electricConfig, schema: config.schema })
	const awaitTxIdEffect = (
		txid: Txid,
		timeout: number = 30000,
	): Effect.Effect<boolean, TxIdTimeoutError | InvalidTxIdError | AwaitTxIdError> => {
		if (typeof txid !== "number") {
			return Effect.fail(
				new InvalidTxIdError({
					message: `Expected txid to be a number, got ${typeof txid}`,
					receivedType: typeof txid,
				}),
			)
		}

		return Effect.tryPromise({
			try: () => standardConfig.utils.awaitTxId(txid, timeout),
			catch: (error) => {
				if (error instanceof Error && Str.includes("timeout")(Str.toLowerCase(error.message))) {
					return new TxIdTimeoutError({
						message: `Timeout waiting for txid ${txid}`,
						txid,
						timeout,
					})
				}
				return new AwaitTxIdError({
					message: `awaitTxId failed for txid ${txid}: ${error instanceof Error ? error.message : String(error)}`,
					txid,
					collectionId: config.id,
					cause: error,
				})
			},
		}).pipe(
			Effect.withSpan("EffectElectricCollection.awaitTxId", {
				attributes: {
					"maple.collection.id": config.id ?? "unknown",
					"maple.electric.txid": txid,
					"maple.electric.timeout_ms": timeout,
				},
			}),
		)
	}

	return {
		...standardConfig,
		utils: {
			...standardConfig.utils,
			awaitTxIdEffect,
		},
	}
}

export type EffectCollection<
	T extends Row<unknown>,
	TKey extends string | number = string | number,
> = Collection<T, TKey> & {
	utils: EffectElectricCollectionUtils
}

/**
 * Accepts an Effect Schema directly and converts it to StandardSchemaV1.
 *
 * @example
 * ```typescript
 * const dashboardsCollection = createEffectCollection({
 *   id: "dashboards",
 *   runtime: mapleRuntime,
 *   shapeOptions: { url: shapeProxyUrl, params: { shape: "dashboards" } },
 *   schema: DashboardRowSchema, // Direct Effect Schema!
 *   getKey: (row) => row.id,
 *   onUpdate: ({ transaction }) => Effect.gen(function* () { ... }),
 * })
 *
 * // dashboardsCollection.utils.awaitTxIdEffect is properly typed!
 * ```
 */
export function createEffectCollection<A extends Row<unknown>, TRuntime>(
	config: Omit<
		EffectElectricCollectionConfig<A, string | number, never, Record<string, never>, TRuntime>,
		"schema"
	> & {
		schema: Schema.Schema<A>
		runtime: ManagedRuntime.ManagedRuntime<TRuntime, unknown>
	},
): EffectCollection<A> {
	// `Schema.Schema<A>` defaults `DecodingServices` to `unknown`, but the helper
	// requires `Decoder<unknown, never>`. The Schemas we accept never carry real
	// decoding services at runtime, so narrow via `Schema.Codec` to make the
	// services explicit.
	const standardSchema = Schema.toStandardSchemaV1(config.schema as Schema.Codec<A, A>)

	// Overload resolution can't discriminate the four signatures from this generic
	// call site, so cast through `Parameters` to pick the "with schema, with runtime"
	// overload explicitly.
	const options = effectElectricCollectionOptions({
		...config,
		schema: standardSchema,
	} as Parameters<typeof effectElectricCollectionOptions>[0])

	type Created = [typeof standardSchema, string | number, EffectElectricCollectionUtils]
	// oxlint-disable-next-line typescript/no-unsafe-argument, typescript/no-explicit-any -- no createCollection overload accepts the generic schema config; the result is typed below
	const collection = tanstackCreateCollection<Created[0], Created[1], Created[2]>(options as any)
	return collection as EffectCollection<A>
}
