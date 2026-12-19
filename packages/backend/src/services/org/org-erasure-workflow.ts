/**
 * Effect Cluster Entity for draining a deleted organization's external data
 * (chat session DOs, R2 replay blobs, source maps, and ranked warehouse delete jobs).
 *
 * Keyed by `orgId` with `concurrency: 1` and persisted `DeliverAt` self-scheduling, so large
 * erasures drain with O(1) Durable Object state, no step cap, and safe re-waking from reconcile.
 */
import { OrgId } from "@maple/primitives"
import { type Effect, Schema } from "effect"
import { makeScheduledEntity } from "@maple/backend/platform/cluster-entity"

const orgErasure = makeScheduledEntity("OrgErasure", Schema.Struct({ orgId: OrgId }), {
	minRescheduleMs: 15_000,
	defaultWindowMs: 15_000,
})

export const OrgErasureEntity = orgErasure.entity

export const makeOrgErasureEntityLayer = (
	runStep: (orgId: OrgId) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) => orgErasure.toLayer(({ orgId }) => runStep(orgId))

/** Enqueues an immediate drain wake for `orgId`, coalescing duplicate wakes within the same 15s slot. */
export const dispatchOrgErasureTrigger = (orgId: OrgId) => orgErasure.dispatch(orgId, { orgId })
