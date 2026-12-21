import type { Row } from "@electric-sql/client"
import type { DeleteMutationFnParams, UpdateMutationFnParams, UtilsRecord } from "@tanstack/db"
import type { ElectricCollectionUtils, Txid } from "@tanstack/electric-db-collection"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Cause, Duration, Effect, Exit, type ManagedRuntime, Option, Schema } from "effect"
import { DeleteError, MissingTxIdError, UpdateError } from "./errors"
import type { EffectDeleteHandler, EffectUpdateHandler } from "./types"

type PromiseMutationHandler<Params> = (params: Params) => Promise<void>

/** Bounded wait for a write's txid on the shape stream so a dead stream cannot hang mutations forever. */
const TXID_AWAIT_TIMEOUT = Duration.seconds(15)
const TXID_AWAIT_TIMEOUT_MS = Duration.toMillis(TXID_AWAIT_TIMEOUT)

class TxidAwaitFailure extends Schema.TaggedError<TxidAwaitFailure>()("@maple/effect-db/TxidAwaitFailure", {
	cause: Schema.Defect(),
}) {}

// Electric deprecated returning `{ txid }`; awaiting it here is what it did with the return value.
// TanStack types a collection's utils as `Record<string, any>`; Electric collections carry `awaitTxId`.
const hasAwaitTxId = (utils: UtilsRecord): utils is Pick<ElectricCollectionUtils, "awaitTxId"> =>
	typeof utils.awaitTxId === "function"

const makeTxidTimeoutError = (id: Txid): Error => {
	const error = new Error(`Timeout waiting for txId: ${id}`)
	error.name = "TimeoutWaitingForTxIdError"
	return error
}

const awaitTxids = <R>(
	utils: UtilsRecord,
	txid: Txid | Array<Txid>,
	operation: "update" | "delete",
	runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
): Promise<void> => {
	if (!hasAwaitTxId(utils)) {
		return Promise.reject(
			new MissingTxIdError({ message: "The collection has no awaitTxId to wait on", operation }),
		)
	}
	const ids = Arr.isArray(txid) ? txid : [txid]
	return runtime
		.runPromise(
			Effect.forEach(
				ids,
				(id) =>
					Effect.tryPromise({
						try: () => utils.awaitTxId(id, TXID_AWAIT_TIMEOUT_MS),
						catch: (cause) => new TxidAwaitFailure({ cause }),
					}).pipe(
						Effect.timeoutOrElse({
							duration: TXID_AWAIT_TIMEOUT,
							orElse: () =>
								Effect.fail(new TxidAwaitFailure({ cause: makeTxidTimeoutError(id) })),
						}),
					),
				{ concurrency: "unbounded" },
			).pipe(Effect.asVoid),
		)
		.catch((error: unknown) => {
			if (Schema.is(TxidAwaitFailure)(error)) {
				return Promise.reject(error.cause)
			}
			return Promise.reject(error)
		})
}

interface MutationParamsLike {
	readonly transaction: { readonly mutations: ReadonlyArray<{ readonly key?: unknown }> }
	readonly collection: { readonly utils: UtilsRecord }
}

function convertMutationHandler<Params extends MutationParamsLike, E, R>(
	operation: "update" | "delete",
	handler: ((params: Params) => Effect.Effect<{ txid: Txid | Array<Txid> }, E, R>) | undefined,
	runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
): PromiseMutationHandler<Params> | undefined {
	if (!handler) return undefined

	const makeError = (key: unknown, cause: unknown) => {
		const message = displayError(cause).message
		return operation === "update"
			? new UpdateError({ message, key, cause })
			: new DeleteError({ message, key, cause })
	}

	return async (params: Params) => {
		const key = params.transaction.mutations[0]?.key
		const effect = handler(params).pipe(
			Effect.catchEager((error: E) => Effect.fail(makeError(key, error))),
		)

		const exit = await runtime.runPromiseExit(effect)

		if (Exit.isFailure(exit)) {
			const cause = exit.cause
			if (Cause.hasInterruptsOnly(cause)) {
				throw Cause.squash(cause)
			}
			const failReason = Arr.findFirst(cause.reasons, Cause.isFailReason)
			if (Option.isSome(failReason)) {
				throw failReason.value.error
			}
			throw makeError(key, cause)
		}

		const result = exit.value

		if (result.txid == null || result.txid === 0) {
			throw new MissingTxIdError({
				message: `${operation === "update" ? "Update" : "Delete"} handler must return a txid`,
				operation,
			})
		}

		await awaitTxids(params.collection.utils, result.txid, operation, runtime)
	}
}

/** Adapts an Effect update handler to Electric's Promise API. */
export function convertUpdateHandler<
	T extends Row<unknown>,
	TKey extends string | number,
	TUtils extends UtilsRecord,
	E = never,
	R = never,
>(
	handler: EffectUpdateHandler<T, TKey, TUtils, E, R> | undefined,
	runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
): PromiseMutationHandler<UpdateMutationFnParams<T, TKey, TUtils>> | undefined {
	return convertMutationHandler("update", handler, runtime)
}

/** Adapts an Effect delete handler to Electric's Promise API. */
export function convertDeleteHandler<
	T extends Row<unknown>,
	TKey extends string | number,
	TUtils extends UtilsRecord,
	E = never,
	R = never,
>(
	handler: EffectDeleteHandler<T, TKey, TUtils, E, R> | undefined,
	runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
): PromiseMutationHandler<DeleteMutationFnParams<T, TKey, TUtils>> | undefined {
	return convertMutationHandler("delete", handler, runtime)
}
