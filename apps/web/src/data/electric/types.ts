import type { GetExtensions, Row, ShapeStreamOptions as SyncStreamOptions } from "@electric-sql/client"
import type { DeleteMutationFnParams, UpdateMutationFnParams, UtilsRecord } from "@tanstack/db"
import type { ElectricCollectionUtils, Txid } from "@tanstack/electric-db-collection"
import type { Effect, ManagedRuntime, Schema } from "effect"

export type EffectUpdateHandler<
	T extends Row<unknown>,
	TKey extends string | number,
	TUtils extends UtilsRecord,
	E = never,
	R = never,
> = (params: UpdateMutationFnParams<T, TKey, TUtils>) => Effect.Effect<{ txid: Txid | Array<Txid> }, E, R>

export type EffectDeleteHandler<
	T extends Row<unknown>,
	TKey extends string | number,
	TUtils extends UtilsRecord,
	E = never,
	R = never,
> = (params: DeleteMutationFnParams<T, TKey, TUtils>) => Effect.Effect<{ txid: Txid | Array<Txid> }, E, R>

export interface BackoffConfig {
	/**
	 * Initial delay in milliseconds before first retry
	 * @default 1000
	 */
	initialDelayMs?: number

	/**
	 * Maximum delay in milliseconds between retries
	 * @default 30000
	 */
	maxDelayMs?: number

	/**
	 * Multiplier for exponential backoff (delay = delay * multiplier)
	 * @default 2
	 */
	multiplier?: number

	/**
	 * Maximum number of retries before giving up, after which the stream stops and
	 * `collection:sync-failed` fires. Set to Infinity for unlimited retries — but
	 * only where an infinite spinner is an acceptable outcome, since a stopped
	 * stream is the only thing that turns "still loading" into "failed".
	 * @default 10
	 */
	maxRetries?: number

	/**
	 * Whether to add random jitter to delays (helps prevent thundering herd)
	 * @default true
	 */
	jitter?: boolean

	/**
	 * Time in milliseconds after which the backoff state resets to initial values
	 * when no errors occur. This prevents indefinitely long delays after recovery.
	 * @default 60000
	 */
	resetTimeoutMs?: number
}

export interface EffectElectricCollectionConfig<T extends Row<unknown>, R> {
	id?: string
	shapeOptions: SyncStreamOptions<GetExtensions<T>>
	getKey: (item: T) => string | number
	schema: Schema.Codec<T, unknown>
	runtime: ManagedRuntime.ManagedRuntime<R, unknown>
	onUpdate?: EffectUpdateHandler<T, string | number, ElectricCollectionUtils<T>, unknown, R>
	onDelete?: EffectDeleteHandler<T, string | number, ElectricCollectionUtils<T>, unknown, R>

	/**
	 * Time in milliseconds after which the collection will be garbage collected
	 */
	gcTime?: number

	startSync?: boolean

	autoIndex?: `off` | `eager`

	/**
	 * Sync mode for the collection
	 * - `eager`: Sync all data immediately during preload
	 * - `on-demand`: Sync data incrementally when queries execute
	 */
	syncMode?: `eager` | `on-demand`

	compare?: (x: T, y: T) => number

	/**
	 * Configuration for exponential backoff on connection errors.
	 * When enabled (default), errors will be retried with increasing delays
	 * instead of immediately retrying.
	 *
	 * Set to `false` to disable backoff entirely.
	 *
	 * @default { initialDelayMs: 1000, maxDelayMs: 30000, multiplier: 2, maxRetries: 10, jitter: true }
	 */
	backoff?: BackoffConfig | false
}
