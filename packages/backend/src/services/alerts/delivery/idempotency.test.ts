import { assert, describe, it } from "@effect/vitest"
import { deliveryIdempotencyKey } from "./idempotency"

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const delivery = (deliveryKey: string, destinationId = "dest_1") => ({
	deliveryKey,
	destination: { id: destinationId },
})

describe("deliveryIdempotencyKey", () => {
	it("is a UUID, so any provider that takes one accepts it", () => {
		assert.match(deliveryIdempotencyKey(delivery("inc_1:dest_1:trigger:1700000000000")), UUID_V4)
	})

	it("is the same when another worker reclaims the delivery", () => {
		// A reclaim changes only the claim (`claimed_by`, `claimed_at`), which the key never reads.
		const first = { ...delivery("inc_1:dest_1:trigger:1700000000000"), claimedBy: "worker-a" }
		const reclaimed = { ...delivery("inc_1:dest_1:trigger:1700000000000"), claimedBy: "worker-b" }
		assert.strictEqual(deliveryIdempotencyKey(first), deliveryIdempotencyKey(reclaimed))
	})

	it("differs between distinct deliveries", () => {
		const trigger = deliveryIdempotencyKey(delivery("inc_1:dest_1:trigger:1700000000000"))
		assert.notStrictEqual(trigger, deliveryIdempotencyKey(delivery("inc_1:dest_1:resolve:1700000060000")))
		assert.notStrictEqual(trigger, deliveryIdempotencyKey(delivery("inc_2:dest_1:trigger:1700000000000")))
	})

	it("differs between destinations sharing a delivery key", () => {
		assert.notStrictEqual(
			deliveryIdempotencyKey(delivery("escalation:esc_1", "dest_1")),
			deliveryIdempotencyKey(delivery("escalation:esc_1", "dest_2")),
		)
	})
})
