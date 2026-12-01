import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	DEFAULT_SECURITY_DUE_DAYS,
	type SecurityFindingEntry,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import { AlertDestinationId, OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { NotificationDispatcher, type NotificationRequest } from "../alerts/NotificationDispatcher"
import { OVERDUE_CHECK_HOUR_UTC, SecurityFindingOverdueService } from "./SecurityFindingOverdueService"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTrackingStore } from "./SecurityFindingTrackingStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const DAY = 24 * 60 * 60 * 1000
const orgOn = Schema.decodeSync(OrgId)("org_on")
const orgOff = Schema.decodeSync(OrgId)("org_off")
const user = Schema.decodeSync(UserId)("user_a")
const destination = Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-0000000000d1")

const finding = (key: string, dueAt: number): SecurityFindingEntry => ({
	source: "cloud",
	findingKey: key,
	severity: "critical",
	title: `Finding ${key}`,
	resource: "i-0abc",
	services: [],
	status: "open",
	firstSeenAt: 0,
	lastSeenAt: 0,
	link: { _tag: "cloud", connectionId: "c", region: "r", source: "guardduty", findingId: key },
	owner: null,
	due: { at: dueAt, source: "policy" },
	overdue: true,
})

interface Harness {
	readonly overdue: Ref.Ref<ReadonlyArray<SecurityFindingEntry>>
	readonly sent: Ref.Ref<ReadonlyArray<NotificationRequest>>
}

const harness = Effect.gen(function* () {
	const overdue = yield* Ref.make<ReadonlyArray<SecurityFindingEntry>>([finding("f-1", 7 * DAY)])
	const sent = yield* Ref.make<ReadonlyArray<NotificationRequest>>([])
	const db = createTestDb(trackedDbs).layer
	const deps = Layer.mergeAll(
		SecurityFindingTrackingStore.layer.pipe(Layer.provide(db)),
		Layer.mock(SecurityFindingsService)({
			list: (tenant) =>
				tenant.orgId === orgOff
					? Effect.fail(new SecurityPostureDisabledError({ message: "off" }))
					: Effect.map(Ref.get(overdue), (findings) => ({
							findings,
							total: findings.length,
							nextOffset: null,
							sources: [],
							window: { startTime: 0, endTime: 0 },
						})),
		}),
		Layer.mock(NotificationDispatcher)({
			dispatch: (_orgId, _ids, request) =>
				Effect.as(
					Ref.update(sent, (all) => [...all, request]),
					{
						delivered: 1,
						failed: 0,
						destinations: [],
					},
				),
		}),
		Layer.mock(Env)({ MAPLE_APP_BASE_URL: "https://app.maple.test" }),
	)
	const layer = Layer.merge(
		Layer.effect(SecurityFindingOverdueService, SecurityFindingOverdueService.make).pipe(
			Layer.provide(deps),
		),
		deps,
	)
	return { harness: { overdue, sent } satisfies Harness, layer }
})

/** Both orgs send overdue notices to one destination. */
const seedPolicies = Effect.gen(function* () {
	const store = yield* SecurityFindingTrackingStore
	const policy = { dueDays: DEFAULT_SECURITY_DUE_DAYS, overdueDestinationIds: [destination] }
	yield* store.putPolicy(orgOn, policy, user)
	yield* store.putPolicy(orgOff, policy, user)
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
				assert.deepStrictEqual(first, { skipped: false, orgs: 2, notified: 1, orgFailures: 1 })
				const again = yield* overdue.runTick()
				assert.strictEqual(again.notified, 0)

				const [notice] = yield* Ref.get(h.sent)
				assert.strictEqual(notice?.ruleName, "Overdue security finding: Finding f-1")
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
})
