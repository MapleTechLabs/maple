import type { Row } from "@electric-sql/client"
import type { DeleteMutationFnParams, UpdateMutationFnParams, UtilsRecord } from "@tanstack/db"
import type { ElectricCollectionUtils, Txid } from "@tanstack/electric-db-collection"
import { Cause, Effect, Exit, type ManagedRuntime, Option, Array as Arr } from "effect"
import { DeleteError, MissingTxIdError, UpdateError } from "./errors"
import type { EffectDeleteHandler, EffectUpdateHandler } from "./types"

type PromiseMutationHandler<Params> = (params: Params) => Promise<void>

// Electric deprecated returning `{ txid }`; awaiting it here is what it did with the return value.
// TanStack types a collection's utils as `Record<string, any>`; Electric collections carry `awaitTxId`.
const hasAwaitTxId = (utils: UtilsRecord): utils is Pick<ElectricCollectionUtils, "awaitTxId"> =>
	typeof utils.awaitTxId === "function"

const awaitTxids = (
	utils: UtilsRecord,
	txid: Txid | Array<Txid>,
	operation: "update" | "delete",
): Promise<void> =>
	hasAwaitTxId(utils)
		? Promise.all(Arr.map(Arr.isArray(txid) ? txid : [txid], (id) => utils.awaitTxId(id))).then(
				() => undefined,
			)
		: Promise.reject(
				new MissingTxIdError({ message: "The collection has no awaitTxId to wait on", operation }),
			)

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
	if (!handler) return undefined

	return async (params: UpdateMutationFnParams<T, TKey, TUtils>) => {
		const effect = handler(params).pipe(
			Effect.catchEager((error: E) =>
				Effect.fail(
					new UpdateError({
						message: `Update operation failed`,
						key: params.transaction.mutations[0]?.key,
						cause: error,
					}),
				),
			),
		)

		const exit = await runtime.runPromiseExit(effect)

		if (Exit.isFailure(exit)) {
			const cause = exit.cause
			const failReason = Arr.findFirst(cause.reasons, Cause.isFailReason)
			if (Option.isSome(failReason)) {
				throw failReason.value.error
			}
			throw new UpdateError({
				message: `Update operation failed unexpectedly`,
				key: params.transaction.mutations[0]?.key,
				cause: cause,
			})
		}

		const result = exit.value

		if (result.txid == null || result.txid === 0) {
			throw new MissingTxIdError({
				message: `Update handler must return a txid`,
				operation: "update",
			})
		}

		await awaitTxids(params.collection.utils, result.txid, "update")
	}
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
	if (!handler) return undefined

	return async (params: DeleteMutationFnParams<T, TKey, TUtils>) => {
		const effect = handler(params).pipe(
			Effect.catchEager((error: E) =>
				Effect.fail(
					new DeleteError({
						message: `Delete operation failed`,
						key: params.transaction.mutations[0]?.key,
						cause: error,
					}),
				),
			),
		)

		const exit = await runtime.runPromiseExit(effect)

		if (Exit.isFailure(exit)) {
			const cause = exit.cause
			const failReason = Arr.findFirst(cause.reasons, Cause.isFailReason)
			if (Option.isSome(failReason)) {
				throw failReason.value.error
			}
			throw new DeleteError({
				message: `Delete operation failed unexpectedly`,
				key: params.transaction.mutations[0]?.key,
				cause: cause,
			})
		}

		const result = exit.value

		if (result.txid == null || result.txid === 0) {
			throw new MissingTxIdError({
				message: `Delete handler must return a txid`,
				operation: "delete",
			})
		}

		await awaitTxids(params.collection.utils, result.txid, "delete")
	}
}
