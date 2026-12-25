import { assert, describe, it } from "@effect/vitest"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { MigrationPullRequests, MigrationServices } from "@maple/db/tables"
import * as PG from "@maple-dev/effect-orm/postgres"
import { type MigrationLiveSince, NOT_LIVE_YET } from "@maple/domain/migration/model"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, DateTime, Effect, Option } from "effect"
import {
	compiledQueryAnswering,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { isProductionEnvironment, liveSearchOf, readLiveServices } from "./live-detection"
import { ORG, seedMigration } from "./migration-test-support"

const freshDb = useFreshTestDb()
const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 10, 12)
/** When the migration began. */
const createdAt = NOW - 96 * HOUR
const NEVER = { liveLookedAt: null, createdAt, importState: "waiting" } as const

/** The rows as they are stored, for a search. */
const factsWith = (services: Readonly<Record<string, MigrationLiveSince>>, pullRequestAt: number) =>
	Effect.gen(function* () {
		yield* seedMigration({
			now: NOW,
			services,
			pullRequestAt,
		})
		return yield* Database.use((database) =>
			database.execute((db) =>
				Effect.all({
					services: db.run(
						PG.from(MigrationServices)
							.select()
							.where(($) => [$.orgId.eq(ORG)]),
					),
					pullRequests: db.run(
						PG.from(MigrationPullRequests)
							.select()
							.where(($) => [$.orgId.eq(ORG)]),
					),
				}),
			),
		)
	}).pipe(Effect.provide(freshDb().layer))

const namesOf = (search: ReturnType<typeof liveSearchOf>) =>
	Arr.map(search?.services ?? [], ({ service }) => service)

describe("isProductionEnvironment", () => {
	it("leaves out the places a service runs before the deploy", () => {
		for (const name of [
			"dev",
			"Development",
			"local",
			"test",
			"staging",
			"eu-staging-1",
			"preview",
			"pr-12",
			"pr12",
		]) {
			assert.isFalse(isProductionEnvironment(name), name)
		}
		for (const name of ["", "production", "prod", "prd-eu", "live", "contest", "latest", "device"]) {
			assert.isTrue(isProductionEnvironment(name), name)
		}
	})
})

describe("liveSearchOf", () => {
	it.effect("looks only while a pull request is open or merged and something is missing", () =>
		Effect.gen(function* () {
			const half: MigrationLiveSince = { traces: NOW - HOUR, logs: null, metrics: null }
			const stale: MigrationLiveSince = { traces: NOW - 25 * HOUR, logs: null, metrics: null }
			const whole: MigrationLiveSince = { traces: NOW, logs: NOW, metrics: NOW }
			const facts = yield* factsWith({ api: NOT_LIVE_YET, half, stale, whole }, NOW - 3 * HOUR)
			const search = liveSearchOf(NEVER, facts.services, facts.pullRequests, NOW)
			assert.sameMembers(namesOf(search), ["api", "half"])
			assert.strictEqual(search?.from, NOW - 3 * HOUR)
			// A day back at most, however old the pull request is.
			assert.strictEqual(
				liveSearchOf(
					{ ...NEVER, liveLookedAt: NOW },
					facts.services,
					facts.pullRequests,
					NOW + 90 * HOUR,
				)?.from,
				NOW + 66 * HOUR,
			)
			assert.isNull(liveSearchOf(NEVER, facts.services, [], NOW))
			assert.isNull(
				liveSearchOf(
					NEVER,
					facts.services,
					Arr.map(facts.pullRequests, (row) => ({ ...row, state: "closed" as const })),
					NOW,
				),
			)
		}),
	)

	it.effect("looks for a service that was left out until the import is done", () =>
		Effect.gen(function* () {
			const whole: MigrationLiveSince = { traces: NOW, logs: NOW, metrics: NOW }
			const facts = yield* factsWith({ api: whole, batch: NOT_LIVE_YET }, NOW - 3 * HOUR)
			const services = Arr.map(facts.services, (row) => ({ ...row, skipped: row.service === "batch" }))
			assert.deepStrictEqual(namesOf(liveSearchOf(NEVER, services, facts.pullRequests, NOW)), ["batch"])
			const done = { ...NEVER, importState: "done" } as const
			assert.isNull(liveSearchOf(done, services, facts.pullRequests, NOW))
			// A service that is still to go live brings more days, of this one too.
			const waiting = Arr.map(services, (row) =>
				row.service === "api" ? { ...row, liveSince: NOT_LIVE_YET } : row,
			)
			assert.sameMembers(namesOf(liveSearchOf(done, waiting, facts.pullRequests, NOW)), [
				"api",
				"batch",
			])
		}),
	)

	it.effect("looks often after a merge, then less and less", () =>
		Effect.gen(function* () {
			const facts = yield* factsWith({ api: NOT_LIVE_YET }, NOW)
			const MINUTE = 60_000
			const after = (elapsed: number, state: "open" | "merged" = "merged") => {
				const at = NOW + elapsed
				const search = liveSearchOf(
					{ ...NEVER, liveLookedAt: at },
					facts.services,
					Arr.map(facts.pullRequests, (row) => ({ ...row, state, stateChangedAt: NOW })),
					at,
				)
				return ((search?.dueAt ?? 0) - at) / MINUTE
			}
			assert.strictEqual(after(HOUR), 1)
			assert.strictEqual(after(3 * HOUR), 15)
			assert.strictEqual(after(7 * 24 * HOUR), 60)
			assert.strictEqual(after(HOUR, "open"), 5)
		}),
	)

	it.effect("reads back to the pull request once after a merge that was reported late", () =>
		Effect.gen(function* () {
			const facts = yield* factsWith({ api: NOT_LIVE_YET }, NOW - 72 * HOUR)
			const merged = Arr.map(facts.pullRequests, (row) => ({ ...row, stateChangedAt: NOW }))
			const from = (liveLookedAt: number) =>
				liveSearchOf({ ...NEVER, liveLookedAt }, facts.services, merged, NOW)?.from
			assert.strictEqual(from(NOW - HOUR), NOW - 72 * HOUR)
			assert.strictEqual(from(NOW), NOW - 24 * HOUR)
		}),
	)

	it.effect("reads back to the start of the migration for one that was merged before it was reported", () =>
		Effect.gen(function* () {
			const facts = yield* factsWith({ api: NOT_LIVE_YET }, NOW)
			const merged = Arr.map(facts.pullRequests, (row) => ({ ...row, stateChangedAt: row.createdAt }))
			assert.strictEqual(liveSearchOf(NEVER, facts.services, merged, NOW)?.from, createdAt)
		}),
	)
})

describe("readLiveServices", () => {
	it.effect("asks for first rows only when something new arrived", () =>
		Effect.gen(function* () {
			const traces = NOW - 2 * HOUR
			const facts = yield* factsWith(
				{ api: { traces, logs: null, metrics: null }, web: NOT_LIVE_YET },
				NOW - 3 * HOUR,
			)
			const search = Option.getOrThrow(
				Option.fromNullOr(liveSearchOf(NEVER, facts.services, facts.pullRequests, NOW)),
			)
			const asked: Array<string> = []
			const read = (arrived: ReadonlyArray<Record<string, unknown>>) =>
				readLiveServices(
					makeWarehouseServiceStub({
						compiledQuery: compiledQueryAnswering((_query, options) => {
							asked.push(options?.context ?? "")
							if (options?.context === "migrationSentBefore") return []
							return options?.context === "migrationArrived"
								? arrived
								: [
										{
											signal: "logs",
											service: "api",
											environment: "production",
											firstSeen: formatWarehouseDateTime(NOW - HOUR),
										},
										{
											signal: "traces",
											service: "web",
											environment: "staging",
											firstSeen: formatWarehouseDateTime(NOW - HOUR),
										},
									]
						}),
					}),
					ORG,
					search,
					NOW,
				)
			// Only the signal that is known already.
			assert.deepStrictEqual(yield* read([{ service: "api", traces: 9, logs: 0, metrics: 0 }]), [])
			assert.deepStrictEqual(asked, ["migrationArrived"])
			assert.deepStrictEqual(
				yield* read([
					{ service: "api", traces: 9, logs: 4, metrics: 0 },
					{ service: "web", traces: 1, logs: 0, metrics: 0 },
				]),
				[{ service: "api", isNew: false, liveSince: { traces, logs: NOW - HOUR, metrics: null } }],
			)
		}),
	)

	it.effect("takes rows that name no environment only once something is merged", () =>
		Effect.gen(function* () {
			const facts = yield* factsWith({ api: NOT_LIVE_YET }, NOW - 3 * HOUR)
			const firstOf = (state: "open" | "merged", environment: string) =>
				Effect.gen(function* () {
					const search = Option.getOrThrow(
						Option.fromNullOr(
							liveSearchOf(
								NEVER,
								facts.services,
								Arr.map(facts.pullRequests, (row) => ({ ...row, state })),
								NOW,
							),
						),
					)
					const found = yield* readLiveServices(
						makeWarehouseServiceStub({
							compiledQuery: compiledQueryAnswering((_query, options) =>
								options?.context === "migrationSentBefore"
									? []
									: options?.context === "migrationArrived"
										? [{ service: "api", traces: 1, logs: 0, metrics: 0 }]
										: [
												{
													signal: "traces",
													service: "api",
													environment,
													firstSeen: formatWarehouseDateTime(NOW - HOUR),
												},
											],
							),
						}),
						ORG,
						search,
						NOW,
					)
					return found[0]?.liveSince.traces ?? null
				})
			assert.isNull(yield* firstOf("open", ""))
			assert.strictEqual(yield* firstOf("open", "production"), NOW - HOUR)
			assert.strictEqual(yield* firstOf("merged", ""), NOW - HOUR)
			assert.isNull(yield* firstOf("merged", "development"))
		}),
	)

	it.effect("takes the merge as the switch of what a service sent to Maple before", () =>
		Effect.gen(function* () {
			const facts = yield* factsWith({ api: NOT_LIVE_YET }, NOW - 72 * HOUR)
			const first = (signal: string, at: number) => ({
				signal,
				service: "api",
				environment: "production",
				firstSeen: formatWarehouseDateTime(at),
			})
			const answers = new Map<string | undefined, ReadonlyArray<Record<string, unknown>>>([
				["migrationArrived", [{ service: "api", traces: 3, logs: 9, metrics: 0 }]],
				// Its logs came to Maple already, its traces are new: those were only tested.
				[
					"migrationSentBefore",
					[
						first("logs", NOW - 90 * HOUR),
						{ ...first("traces", NOW - 80 * HOUR), environment: "staging" },
					],
				],
				["migrationFirstLive", [first("logs", NOW - 72 * HOUR), first("traces", NOW - HOUR)]],
			])
			const liveOf = (state: "open" | "merged", stateChangedAt = NOW - 2 * HOUR) =>
				Effect.gen(function* () {
					const pullRequests = Arr.map(facts.pullRequests, (row) => ({
						...row,
						state,
						stateChangedAt,
					}))
					const search = Option.getOrThrow(
						Option.fromNullOr(liveSearchOf(NEVER, facts.services, pullRequests, NOW)),
					)
					const found = yield* readLiveServices(
						makeWarehouseServiceStub({
							compiledQuery: compiledQueryAnswering(
								(_query, options) => answers.get(options?.context) ?? [],
							),
						}),
						ORG,
						search,
						NOW,
					)
					return Arr.map(found, ({ liveSince }) => liveSince)
				})
			assert.deepStrictEqual(yield* liveOf("open"), [])
			assert.deepStrictEqual(yield* liveOf("merged"), [
				{ traces: NOW - HOUR, logs: NOW - 2 * HOUR, metrics: null },
			])
			// Maple knows of that hour only that it has rows.
			const midnight = DateTime.toEpochMillis(DateTime.startOf(DateTime.makeUnsafe(NOW), "day"))
			assert.deepStrictEqual(yield* liveOf("merged", midnight + 20 * 60_000), [
				{ traces: NOW - HOUR, logs: midnight, metrics: null },
			])
		}),
	)
})
