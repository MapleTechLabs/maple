/**
 * The Acme world, live: the engine started and seeded, and the app's MCP services pointed at it.
 * Shared by the golden test and the model eval, so both read the same rows through the same tools.
 */
import { DateTime, Effect, Exit, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { makeEvalRuntime, type EvalRuntime } from "../../mcp/__evals__/eval-runtime"
import { restoreWarehouse } from "../../mcp/__evals__/fake-warehouse"
import { FIXTURES } from "../../mcp/__evals__/utils"
import { startChdbWarehouse } from "./chdb-warehouse"
import { productScenarios, type Scenario } from "./scenarios"
import { makeWorld, type World, worldInserts } from "./world"

export interface ProductWorld {
	readonly rt: EvalRuntime
	readonly world: World
	readonly scenarios: ReadonlyArray<Scenario>
	readonly dispose: () => Promise<void>
}

export const startSeededRuntime = async (inserts: ReadonlyArray<string>) => {
	const scope = Scope.makeUnsafe()
	const close = Effect.sync(restoreWarehouse).pipe(Effect.andThen(Scope.close(scope, Exit.void)))
	const { rt, warehouse } = await Effect.runPromise(
		Effect.gen(function* () {
			const warehouse = yield* startChdbWarehouse
			yield* Effect.forEach(inserts, (insert) => warehouse.exec(insert), { discard: true })
			return { rt: makeEvalRuntime(), warehouse }
		}).pipe(
			Scope.provide(scope),
			Effect.onError(() => close),
			Effect.provide(FetchHttpClient.layer),
		),
	)
	return {
		rt,
		readCount: warehouse.readCount,
		ingestTraces: (json: string) =>
			Effect.runPromise(warehouse.ingestTraces(json).pipe(Effect.provide(FetchHttpClient.layer))),
		dispose: () => Effect.runPromise(Effect.promise(() => rt.dispose()).pipe(Effect.ensuring(close))),
	}
}

export const startProductWorld = async (): Promise<ProductWorld> => {
	const world = makeWorld(DateTime.nowUnsafe().epochMilliseconds)
	return {
		...(await startSeededRuntime(worldInserts(world, FIXTURES.orgId))),
		world,
		scenarios: productScenarios(world),
	}
}
