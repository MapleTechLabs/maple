import { createHash } from "node:crypto"
import { String as Str } from "effect"
import type { DispatchContext } from "./context"

/**
 * The key a provider dedupes one notification by, UUID-shaped. Built from the destination and the
 * delivery key, both fixed when the delivery is queued, so a reclaimed or retried send carries the
 * same key. Never from the claim (`claimed_by`), which changes when another worker takes the row.
 */
export const deliveryIdempotencyKey = (
	context: Pick<DispatchContext, "deliveryKey"> & { readonly destination: { readonly id: string } },
): string => {
	const hex = createHash("sha256")
		.update(`alert-delivery\u0000${context.destination.id}\u0000${context.deliveryKey}`)
		.digest("hex")
	const variant = ((Number.parseInt(Str.slice(16, 17)(hex), 16) & 0x3) | 0x8).toString(16)
	return `${Str.slice(0, 8)(hex)}-${Str.slice(8, 12)(hex)}-4${Str.slice(13, 16)(hex)}-${variant}${Str.slice(17, 20)(hex)}-${Str.slice(20, 32)(hex)}`
}
