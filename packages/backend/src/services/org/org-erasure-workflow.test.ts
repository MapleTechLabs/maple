import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { WorkflowEngine } from "effect/workflow"
import { makeOrgErasureWorkflowLayer, OrgErasureWorkflow } from "./org-erasure-workflow"

describe("OrgErasureWorkflow", () => {
	it.effect("steps through multi-stage erasure with durable sleeps and deduplicates per org", () => {
		const steps: Array<string> = []
		const layer = makeOrgErasureWorkflowLayer((orgId) =>
			Effect.sync(() => {
				steps.push(orgId)
				if (steps.length === 1) return { nextAtMs: 15_000 }
				if (steps.length === 2) return { nextAtMs: 75_000 }
				return { nextAtMs: null }
			}),
		).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

		return Effect.gen(function* () {
			yield* OrgErasureWorkflow.execute({ orgId: "org_deleted" }, { discard: true })
			// Duplicate start for the same orgId reuses the existing workflow execution.
			yield* OrgErasureWorkflow.execute({ orgId: "org_deleted" }, { discard: true })
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(steps, ["org_deleted"])

			yield* TestClock.adjust("15 seconds")
			assert.deepStrictEqual(steps, ["org_deleted", "org_deleted"])

			yield* TestClock.adjust("60 seconds")
			assert.deepStrictEqual(steps, ["org_deleted", "org_deleted", "org_deleted"])

			// Completed workflow does not run again.
			yield* TestClock.adjust("10 minutes")
			assert.lengthOf(steps, 3)
		}).pipe(Effect.provide(layer))
	})
})
