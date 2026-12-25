import { assert, describe, it } from "@effect/vitest"
import {
	DEFAULT_SECURITY_DUE_DAYS,
	type SecurityFindingEntry,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { AlertDestinations } from "@maple/db/tables"
import { AlertDestinationId, OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Option, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { ProductId } from "@maple/domain/product"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	NotificationDispatcher,
	type NotificationDestinationResult,
	type NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import { OVERDUE_CHECK_HOUR_UTC, SecurityFindingOverdueService } from "./SecurityFindingOverdueService"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTrackingStore } from "./SecurityFindingTrackingStore"

const freshDb = useFreshTestDb()

const DAY = 24 * 60 * 60 * 1000
const orgOn = Schema.decodeSync(OrgId)("org_on")
const orgOff = Schema.decodeSync(OrgId)("org_off")
const user = Schema.decodeSync(UserId)("user_a")
const destinationOn = Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-0000000000d1")
const destinationOff = Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-0000000000d2")

const finding = (key: string, dueAt: number): SecurityFindingEntry => ({
	source: "cloud",
	findingKey: key,
	severity: "critical",
	title: `Finding ${key}`,
	resource: "i-0abc",
	services: [],
	status: "open",
	detail: "",
	firstSeenAt: 0,
	lastSeenAt: 0,
	link: { _tag: "cloud", connectionId: "c", region: "r", source: "guardduty", findingId: key },
	owner: null,
	due: { at: dueAt, source: "policy" },
	overdue: true,
	ticket: null,
})

interface Harness {
	readonly overdue: Ref.Ref<ReadonlyArray<SecurityFindingEntry>>
	readonly sent: Ref.Ref<ReadonlyArray<NotificationRequest>>
	/** While true, every destination refuses the notice. */
	readonly failing: Ref.Ref<boolean>
}

const harnessFor = (orgProduct: Layer.Layer<OrgProductService> = OrgProductService.fixed()) =>
	Effect.gen(function* () {
		const overdue = yield* Ref.make<ReadonlyArray<SecurityFindingEntry>>([finding("f-1", 7 * DAY)])
		const sent = yield* Ref.make<ReadonlyArray<NotificationRequest>>([])
		const failing = yield* Ref.make(false)
		const db = freshDb().layer
		const deps = Layer.mergeAll(
			SecurityFindingTrackingStore.layer.pipe(Layer.provide(db)),
			Layer.mock(SecurityFindingsService)({
				overdueToNotify: (tenant) =>
					tenant.orgId === orgOff
						? Effect.fail(new SecurityPostureDisabledError({ message: "off" }))
						: Ref.get(overdue),
			}),
			Layer.mock(NotificationDispatcher)({
				dispatch: (_orgId, ids, request) =>
					Effect.flatMap(Ref.get(failing), (fails) =>
						fails
							? Effect.succeed({
									delivered: 0,
									failed: ids.length,
									destinations: Arr.map(
										ids,
										(destinationId): NotificationDestinationResult => ({
											destinationId,
											destinationName: null,
											status: "failed",
											error: "HTTP 503",
										}),
									),
								})
							: Effect.as(
									Ref.update(sent, (all) => [...all, request]),
									{ delivered: 1, failed: 0, destinations: [] },
								),
					),
			}),
			orgProduct,
		)
		const layer = Layer.mergeAll(
			Layer.effect(SecurityFindingOverdueService, SecurityFindingOverdueService.make).pipe(
				Layer.provide(deps),
			),
			deps,
			db,
		)
		return { harness: { overdue, sent, failing } satisfies Harness, layer }
	})
const harness = harnessFor()

const ACME_LINKS = OrgProductService.fixed({
	productId: Schema.decodeSync(ProductId)("acme"),
	name: "Acme",
	baseUrl: "https://app.acme.test",
	fromName: "Acme",
})

/** Each org sends overdue notices to a destination of its own. */
const seedPolicies = Effect.gen(function* () {
	const store = yield* SecurityFindingTrackingStore
	const database = yield* Database
	yield* Effect.forEach(
		[
			{ orgId: orgOn, id: destinationOn },
			{ orgId: orgOff, id: destinationOff },
		],
		({ orgId, id }) =>
			Effect.gen(function* () {
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertDestinations).values({
							id,
							orgId,
							name: "Primary webhook",
							type: "webhook",
							enabled: true,
							configJson: { type: "webhook", url: "https://example.com/alerts" },
							secretCiphertext: "",
							secretIv: "",
							secretTag: "",
							lastTestedAt: null,
							lastTestError: null,
							lastFailureAt: null,
							disabledAt: null,
							disabledReason: null,
							createdAt: 0,
							updatedAt: 0,
							createdBy: user,
							updatedBy: user,
						}),
					),
				)
				const saved = yield* store.putPolicy(
					orgId,
					{ dueDays: DEFAULT_SECURITY_DUE_DAYS, overdueDestinationIds: [id] },
					user,
				)
				assert.isTrue(Option.isSome(saved))
			}),
		{ discard: true },
	)
})

describe("SecurityFindingOverdueService", () => {
	it.effect("notifies once per finding and due date, and skips outside the daily hour", () =>
		Effect.gen(function* () {
			const { harness: h, layer } = yield* harness
			yield* Effect.gen(function* () {
				yield* seedPolicies
				const overdue = yield* SecurityFindingOverdueService

				yield* TestClock.setTime(10 * DAY + (OVERDUE_CHECK_HOUR_UTC - 1) * 60 * 60 * 1000)
				assert.isTrue((yield* overdue.runTick()).skipped)
				assert.strictEqual((yield* Ref.get(h.sent)).length, 0)

				yield* TestClock.setTime(10 * DAY + OVERDUE_CHECK_HOUR_UTC * 60 * 60 * 1000)
				const first = yield* overdue.runTick()
				// The org out of the rollout is skipped, not counted as a failure.
				assert.deepStrictEqual(first, {
					skipped: false,
					orgs: 2,
					notified: 1,
					orgFailures: 0,
					orgsDisabled: 1,
					failedDeliveries: 0,
				})
				const again = yield* overdue.runTick()
				assert.strictEqual(again.notified, 0)

				const [notice] = yield* Ref.get(h.sent)
				assert.strictEqual(notice?.ruleName, "Overdue security finding: Finding f-1")
				assert.strictEqual(notice?.detail, "This critical finding was due on 1970-01-08")
				assert.strictEqual(
					notice?.linkUrl,
					"https://app.maple.test/security/findings?source=cloud&status=all&q=f-1",
				)

				// A new due date that passes again notifies again; a new finding notifies once.
				yield* Ref.set(h.overdue, [finding("f-1", 9 * DAY), finding("f-2", 8 * DAY)])
				const moved = yield* overdue.runTick({ force: true })
				assert.strictEqual(moved.notified, 2)
				assert.deepStrictEqual(
					Arr.map(yield* Ref.get(h.sent), (request) => request.ruleId),
					["cloud:f-1", "cloud:f-1", "cloud:f-2"],
				)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("keeps a notice no destination took for the next run", () =>
		Effect.gen(function* () {
			const { harness: h, layer } = yield* harness
			yield* Effect.gen(function* () {
				yield* seedPolicies
				const overdue = yield* SecurityFindingOverdueService
				yield* Ref.set(h.failing, true)
				const failed = yield* overdue.runTick({ force: true })
				assert.strictEqual(failed.notified, 0)
				assert.strictEqual(failed.failedDeliveries, 1)

				yield* Ref.set(h.failing, false)
				const retried = yield* overdue.runTick({ force: true })
				assert.strictEqual(retried.notified, 1)
				assert.strictEqual((yield* Ref.get(h.sent)).length, 1)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("links a product's org notice to the product's app", () =>
		Effect.gen(function* () {
			const { harness: h, layer } = yield* harnessFor(ACME_LINKS)
			yield* Effect.gen(function* () {
				yield* seedPolicies
				yield* (yield* SecurityFindingOverdueService).runTick({ force: true })
				const [notice] = yield* Ref.get(h.sent)
				assert.strictEqual(
					notice?.linkUrl,
					"https://app.acme.test/security/findings?source=cloud&status=all&q=f-1",
				)
			}).pipe(Effect.provide(layer))
		}),
	)
})
