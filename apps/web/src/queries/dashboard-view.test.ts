import { DashboardDocument } from "@maple/domain/http"
import type { DashboardRow } from "@maple/web-data/collections/dashboards"
import { createCollection, localOnlyCollectionOptions } from "@tanstack/db"
import { Effect, Layer, Number as Num, Ref, Schema, Stream } from "effect"
import { Query } from "effect/ui"
import { expect, test } from "vitest"
import { type OrgCollectionSet, OrgCollections } from "../data/collections/org-collections"
import { BLANK } from "../pages/dashboards/view-states"
import { LiveDashboardBoard } from "./dashboard-view"

const rowOf = (index: number): DashboardRow => {
	const id = `00000000-0000-4000-8000-00000000000${index}`
	return {
		org_id: "org_a",
		id,
		name: `Board ${index}`,
		payload_json: { ...Schema.encodeSync(DashboardDocument)(BLANK), id },
		created_at: BLANK.createdAt,
		updated_at: BLANK.updatedAt,
		created_by: "user_a",
		updated_by: "user_a",
		version: 1,
	}
}

test("a change to another board leaves an open board's live query silent", () => {
	const [open, other] = [rowOf(1), rowOf(2)]
	const dashboards = createCollection(
		localOnlyCollectionOptions<DashboardRow, string>({
			getKey: (row) => row.id,
			initialData: [open, other],
		}),
	)
	return Effect.runPromise(
		Effect.gen(function* () {
			const answers = yield* Ref.make(0)
			const org = Layer.mock(OrgCollections)({
				liveFor: (_orgId, build) =>
					// SAFETY: a board's query reads the dashboards collection of the set alone.
					build({ dashboards } as unknown as OrgCollectionSet).pipe(
						Stream.tap(() => Ref.update(answers, Num.increment)),
					),
			})
			const change = (id: string) =>
				Effect.sync(() =>
					dashboards.update(id, (draft) => {
						draft.version += 1
						draft.name = "Renamed"
					}),
				).pipe(Effect.andThen(Effect.sleep("20 millis")))
			yield* Effect.gen(function* () {
				yield* Effect.forkChild(
					Stream.runDrain(
						LiveDashboardBoard.changes({ orgId: "org_a", dashboardId: open.id, attempt: 0 }),
					),
				)
				yield* Effect.sleep("20 millis")
				const opened = yield* Ref.get(answers)
				yield* change(other.id)
				expect(yield* Ref.get(answers)).toBe(opened)
				yield* change(open.id)
				expect(yield* Ref.get(answers)).toBeGreaterThan(opened)
			}).pipe(Effect.provide(Layer.merge(Layer.provide(LiveDashboardBoard.layer, org), Query.layer())))
		}).pipe(Effect.scoped),
	)
})
