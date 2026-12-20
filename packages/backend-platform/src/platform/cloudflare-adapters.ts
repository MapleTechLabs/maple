/**
 * Shared adapters from Alchemy's Cloudflare binding clients to Maple's backend ports.
 */
import type * as Cloudflare from "@alchemy.run/cloudflare"
import { dischargeRuntimeContext } from "@maple/infra/worker-runtime"
import { Array as Arr, Effect, Option } from "effect"
import {
	type ObjectStore,
	ObjectStoreError,
	type RateLimiter,
	RateLimitBindingError,
	type WritableObjectStore,
} from "./bindings"

export const rateLimiterAdapter = (client: Cloudflare.Workers.RateLimitClient): RateLimiter => ({
	limit: (key) =>
		dischargeRuntimeContext(client.limit({ key })).pipe(
			Effect.mapError(
				(error) =>
					new RateLimitBindingError({
						message: "Cloudflare rate-limit binding call failed",
						cause: error.cause,
					}),
			),
		),
})

const objectStoreError = (error: { readonly message: string; readonly cause: unknown }) =>
	new ObjectStoreError({ message: error.message, cause: error.cause })

export const readOnlyObjectStoreAdapter = (client: Cloudflare.R2.ReadBucketClient): ObjectStore => ({
	getBytes: (key) =>
		dischargeRuntimeContext(client.get(key)).pipe(
			Effect.flatMap((object) =>
				object === null ? Effect.succeed(Option.none<Uint8Array>()) : Effect.asSome(object.bytes()),
			),
			Effect.mapError(objectStoreError),
		),
})

export const writableObjectStoreAdapter = (
	client: Cloudflare.R2.ReadWriteBucketClient,
): WritableObjectStore => ({
	...readOnlyObjectStoreAdapter(client),
	list: ({ prefix, startAfter, limit }) =>
		dischargeRuntimeContext(
			client.list({
				prefix,
				limit,
				...Option.match(Option.fromUndefinedOr(startAfter), {
					onNone: () => undefined,
					onSome: (cursor) => ({ startAfter: cursor }),
				}),
			}),
		).pipe(
			Effect.mapBoth({
				onSuccess: (page) => ({
					objects: Arr.map(page.objects, (object) => ({
						key: object.key,
						uploadedAt: object.uploaded.getTime(),
					})),
					truncated: page.truncated,
				}),
				onFailure: objectStoreError,
			}),
		),
	put: (key, bytes, contentType) =>
		dischargeRuntimeContext(client.put(key, bytes, { httpMetadata: { contentType } })).pipe(
			Effect.asVoid,
			Effect.mapError(objectStoreError),
		),
	delete: (keys) =>
		keys.length === 0
			? Effect.void
			: dischargeRuntimeContext(client.delete([...keys])).pipe(Effect.mapError(objectStoreError)),
})
