import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, DateTime, Effect, Layer } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { StatusPageComponentId, UptimeMonitorId, UserId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { keepComponentHistory } from "./component-history"
import { StatusPageSnapshotBuilder, toStatusPageDraft } from "./StatusPageSnapshotBuilder"
import { StatusPagesService } from "./StatusPagesService"
import {
	DAY_MS,
	newPageId,
	NOW,
	ORG,
	seedComponent,
	seedDaily,
	seedMonitor,
	seedPage,
	USER,
} from "./status-page-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const day = (offset: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(NOW + offset * DAY_MS))

/** Monitors A (10 checks a day) and B (20), both with history since four days ago; the component on A. */
const withComponent = <A, E>(
	draft: boolean,
	run: (input: {
		readonly componentId: StatusPageComponentId
		readonly a: UptimeMonitorId
		readonly b: UptimeMonitorId
		readonly pageId: ReturnType<typeof newPageId>
		/** Checks per day over the last five days, oldest first. */
		readonly checks: (
			nowMs?: number,
		) => Effect.Effect<ReadonlyArray<number>, unknown, StatusPageSnapshotBuilder>
	}) => Effect.Effect<A, E, StatusPagesService | StatusPageSnapshotBuilder | Database>,
) => {
	const testDb = createTestDb(trackedDbs)
	const layer = Layer.mergeAll(
		Layer.effect(StatusPagesService, StatusPagesService.make),
		StatusPageSnapshotBuilder.layer,
	).pipe(Layer.provideMerge(testDb.layer))
	return Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const pageId = newPageId()
		const componentId = StatusPageComponentId.make(SecureRandom.uuidV4Unsafe())
		const a = UptimeMonitorId.make(SecureRandom.uuidV4Unsafe())
		const b = UptimeMonitorId.make(SecureRandom.uuidV4Unsafe())
		yield* seedPage(testDb, { id: pageId, slug: "acme-swap", draft })
		yield* Effect.forEach(
			[
				[a, 10],
				[b, 20],
			] as const,
			([monitorId, checks]) =>
				seedMonitor(testDb, { id: monitorId, status: "up" }).pipe(
					Effect.andThen(
						Effect.forEach([-4, -3, -2, -1, 0, 1, 2], (offset) =>
							seedDaily(testDb, {
								monitorId,
								day: day(offset),
								checks,
								failures: 0,
								downChecks: 0,
								lastCheckAt: NOW,
							}),
						),
					),
				),
		)
		yield* seedComponent(testDb, { id: componentId, pageId, name: "API", position: 0, monitorId: a })
		const checks = (nowMs = NOW) =>
			Effect.gen(function* () {
				const builder = yield* StatusPageSnapshotBuilder
				const snapshot = yield* builder.build(pageId, nowMs)
				return Arr.map(Arr.takeRight(snapshot.components[0]?.days ?? [], 5), (bar) => bar.checks)
			})
		return yield* run({ componentId, a, b, pageId, checks })
	}).pipe(Effect.provide(layer))
}

describe("a component whose monitor changes", () => {
	it.effect("keeps its past days, and counts the new monitor from today", () =>
		withComponent(false, ({ componentId, b, a, checks }) =>
			Effect.gen(function* () {
				const pages = yield* StatusPagesService
				assert.deepStrictEqual(yield* checks(), [10, 10, 10, 10, 10])
				yield* pages.updateComponent(ORG, componentId, { monitorId: b })
				assert.deepStrictEqual(yield* checks(), [10, 10, 10, 10, 20])
				// Two days on it goes back to A: B's days stay B's.
				yield* TestClock.setTime(NOW + 2 * DAY_MS)
				yield* pages.updateComponent(ORG, componentId, { monitorId: a })
				assert.deepStrictEqual(yield* checks(NOW + 2 * DAY_MS), [10, 10, 20, 20, 10])
			}),
		),
	)

	it.effect("previews the bars saving would give", () =>
		withComponent(false, ({ componentId, a, b, checks }) =>
			Effect.gen(function* () {
				const pages = yield* StatusPagesService
				const builder = yield* StatusPageSnapshotBuilder
				const previewed = (monitorId: UptimeMonitorId, nowMs = NOW) =>
					builder
						.buildDraft(
							ORG,
							toStatusPageDraft({
								name: "Acme",
								slug: "acme-swap",
								components: [{ id: componentId, name: "API", monitor_id: monitorId }],
							}),
							nowMs,
						)
						.pipe(
							Effect.map((snapshot) =>
								Arr.map(
									Arr.takeRight(snapshot.components[0]?.days ?? [], 5),
									(bar) => bar.checks,
								),
							),
						)
				assert.deepStrictEqual(yield* previewed(a), [10, 10, 10, 10, 10])
				assert.deepStrictEqual(yield* previewed(b), [10, 10, 10, 10, 20])
				yield* pages.updateComponent(ORG, componentId, { monitorId: b })
				assert.deepStrictEqual(yield* previewed(b), yield* checks())
				// Two days on, back to A.
				const later = NOW + 2 * DAY_MS
				yield* TestClock.setTime(later)
				const backToA = yield* previewed(a, later)
				yield* pages.updateComponent(ORG, componentId, { monitorId: a })
				assert.deepStrictEqual(backToA, yield* checks(later))
			}),
		),
	)

	it.effect("undone the same day leaves no trace, and other edits keep nothing", () =>
		withComponent(false, ({ componentId, a, b, checks }) =>
			Effect.gen(function* () {
				const pages = yield* StatusPagesService
				yield* pages.updateComponent(ORG, componentId, { name: "Public API", monitorId: a })
				yield* pages.updateComponent(ORG, componentId, { monitorId: b })
				yield* pages.updateComponent(ORG, componentId, { monitorId: a })
				assert.deepStrictEqual(yield* checks(), [10, 10, 10, 10, 10])
			}),
		),
	)

	it.effect("keeps them through the config document too", () =>
		withComponent(false, ({ pageId, b, checks }) =>
			Effect.gen(function* () {
				const pages = yield* StatusPagesService
				const config = yield* pages.getConfig(ORG, pageId)
				yield* pages.applyConfig(
					ORG,
					pageId,
					{
						...config,
						components: Arr.map(config.components, (component) => ({
							...component,
							monitor_id: b,
						})),
					},
					UserId.make(USER),
				)
				assert.deepStrictEqual(yield* checks(), [10, 10, 10, 10, 20])
			}),
		),
	)

	it.effect("keeps them when its monitor is deleted and another is linked later", () =>
		withComponent(false, ({ componentId, a, b, checks }) =>
			Effect.gen(function* () {
				const pages = yield* StatusPagesService
				const database = yield* Database
				yield* database.execute((db) => keepComponentHistory(db, ORG, { monitorId: a }, NOW))
				yield* pages.updateComponent(ORG, componentId, { monitorId: null })
				yield* TestClock.setTime(NOW + 2 * DAY_MS)
				yield* pages.updateComponent(ORG, componentId, { monitorId: b })
				// The days without a monitor have no data.
				assert.deepStrictEqual(yield* checks(NOW + 2 * DAY_MS), [10, 10, 0, 0, 20])
			}),
		),
	)

	it.effect("on a draft page shows the new monitor's whole history", () =>
		withComponent(true, ({ componentId, b, checks }) =>
			Effect.gen(function* () {
				const pages = yield* StatusPagesService
				yield* pages.updateComponent(ORG, componentId, { monitorId: b })
				assert.deepStrictEqual(yield* checks(), [20, 20, 20, 20, 20])
			}),
		),
	)
})
