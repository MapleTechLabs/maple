import { describe, expect, it } from "@effect/vitest"
import { createCollection, localOnlyCollectionOptions } from "@tanstack/db"
import { UpdateError } from "../../../../data/electric"
import { DashboardConcurrencyError, DashboardId, publicHttpErrorBody } from "@maple/domain/http"
import { publicError } from "@maple/domain/http/v2"
import type { DashboardRow } from "@maple/web-data/collections/dashboards"
import { Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { applySectionEdit, SectionEdit } from "../../view/lib/section-edit"
import { commitLayouts } from "./layout"
import { DashboardConflictError, mutateDocumentIn } from "./store"

describe("mutateDocumentIn when someone else saved first", () => {
	const ID = "3f1b7c62-5a1e-4d0f-9a3b-6c2e8d4f1a90"
	const payload = (name: string, tags: ReadonlyArray<string>, x?: number) => ({
		id: ID,
		schemaVersion: 3,
		name,
		tags,
		timeRange: { type: "relative", value: "12h" },
		sections: [
			{
				id: "g",
				title: "Group",
				tabs: [
					{ id: "t", title: "Tab" },
					{ id: "u", title: "Other" },
				],
			},
		],
		widgets:
			x === undefined
				? []
				: [
						{
							id: "stat",
							visualization: "stat",
							dataSource: { kind: "static" },
							display: { title: "Stat" },
							layout: { x, y: 0, w: 3, h: 2 },
							sectionId: "g",
							tabId: "t",
						},
					],
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	})
	const row = (version: number, x?: number): DashboardRow => ({
		org_id: "org_1",
		id: ID,
		name: "Board",
		payload_json: payload("Board", [], x),
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-01T00:00:00.000Z",
		created_by: "user_a",
		updated_by: "user_a",
		version,
	})
	// A 409 as the collection sees it: effect-db's `UpdateError` around the v2 client's decoded envelope.
	const conflict = () =>
		new UpdateError({ message: "Update operation failed", key: ID, cause: conflictEnvelope() })
	const conflictEnvelope = () =>
		Schema.decodeSync(publicError(DashboardConcurrencyError))({
			error: publicHttpErrorBody(
				new DashboardConcurrencyError({
					dashboardId: DashboardId.make(ID),
					message: "Someone else changed this dashboard since it was loaded.",
				}),
			),
		})

	/**
	 * A collection whose first save is refused with a 409 while the other editor's change
	 * (a rename, version 2) syncs in; `afterConflict` answers every save after that.
	 */
	const raced = (afterConflict: () => Promise<void>, positions?: { local?: number; synced: number }) => {
		const sent: Array<{ readonly version: number; readonly payload: unknown }> = []
		let calls = 0
		const collection = createCollection(
			localOnlyCollectionOptions<DashboardRow, string>({
				getKey: (r) => r.id,
				initialData: [row(1, positions?.local)],
				onUpdate: ({ transaction }) => {
					calls += 1
					const { original, modified } = transaction.mutations[0]
					if (calls === 1) {
						setTimeout(() =>
							collection.update(ID, (draft) => {
								draft.version = 2
								draft.name = "Renamed elsewhere"
								draft.payload_json = payload("Renamed elsewhere", [], positions?.synced)
							}),
						)
						return Promise.reject(conflict())
					}
					// The other editor's change is accepted as it arrives.
					if (modified.name === "Renamed elsewhere" && original.version === 1)
						return Promise.resolve()
					sent.push({ version: original.version, payload: modified.payload_json })
					return afterConflict()
				},
			}),
		)
		return { collection, sent }
	}

	it.effect("retries a drop that matches the stale local layout against the newer version", () =>
		Effect.gen(function* () {
			const { collection, sent } = raced(() => Promise.resolve(), { local: 3, synced: 4 })
			const layouts = [{ i: "stat", x: 3, y: 0, w: 3, h: 2 }]
			yield* mutateDocumentIn(collection, ID, (document, nowIso) =>
				commitLayouts(document, layouts, nowIso),
			)
			expect(sent).toMatchObject([
				{
					version: 2,
					payload: { name: "Renamed elsewhere", widgets: [{ id: "stat", layout: { x: 3 } }] },
				},
			])
		}),
	)

	it.effect("never deletes a widget someone added to a group or tab confirmed as empty", () =>
		Effect.forEach(
			[
				SectionEdit.DeleteSection({ sectionId: "g", action: "delete", widgetIds: [] }),
				SectionEdit.DeleteTab({ sectionId: "g", tabId: "t", action: "delete", widgetIds: [] }),
			],
			(edit) =>
				Effect.gen(function* () {
					const { collection, sent } = raced(() => Promise.resolve(), { synced: 4 })
					const error = yield* Effect.flip(
						mutateDocumentIn(collection, ID, (document, nowIso) =>
							applySectionEdit(edit, document, nowIso, () => "new"),
						),
					)
					expect(error).toBeInstanceOf(DashboardConflictError)
					expect(error.message).toContain("Someone else added a widget")
					expect(sent).toEqual([])
				}),
		),
	)

	it.effect("says the dashboard changed when the retry conflicts too", () =>
		Effect.gen(function* () {
			const { collection } = raced(() => Promise.reject(conflict()))
			const error = yield* Effect.flip(
				mutateDocumentIn(collection, ID, (document, nowIso) => ({
					...document,
					tags: ["prod"],
					updatedAt: nowIso,
				})),
			)

			expect(error).toBeInstanceOf(DashboardConflictError)
			expect(error.message).toContain("This dashboard changed before your edit was saved")
		}),
	)

	it.effect("gives up with the conflict message when the newer version never syncs in", () =>
		Effect.gen(function* () {
			let calls = 0
			const collection = createCollection(
				localOnlyCollectionOptions<DashboardRow, string>({
					getKey: (r) => r.id,
					initialData: [row(1)],
					onUpdate: () => {
						calls += 1
						return Promise.reject(conflict())
					},
				}),
			)
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					mutateDocumentIn(collection, ID, (document, nowIso) => ({
						...document,
						tags: ["prod"],
						updatedAt: nowIso,
					})),
				),
			)
			yield* TestClock.adjust("3 seconds")
			const error = yield* Fiber.join(fiber)

			expect(error).toBeInstanceOf(DashboardConflictError)
			// No second PATCH: without the newer version there is nothing to re-apply on.
			expect(calls).toBe(1)
		}),
	)
})
