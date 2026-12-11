import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorFingerprintCandidates,
	ErrorGroupingConfigs,
	ErrorGroupingKeys,
	ErrorIssueFingerprints,
} from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { ErrorsService } from "./ErrorsService"
import { pinGroupingKeys } from "./grouping-keys"
import { OrgGroupingRule } from "@maple/domain/tinybird/grouping-rules"
import { GROUPING_KEY_VERSION, groupingKey } from "@maple/domain/tinybird/grouping"
import { formatWarehouseDateTime } from "@maple/query-engine"
import {
	grouping,
	makeErrorsLayer,
	asIssueId,
	ORG,
	seedIssue,
	seedIngestKey,
	TICK_MS,
	scanRow,
	loadIssueById,
	loadIssuesByFingerprint,
	createdDbs,
} from "./errors-service-test-support"
import { cleanupTestDbs } from "@maple/backend/testing/test-pglite"

afterEach(() => cleanupTestDbs(createdDbs))
afterEach(() => {
	grouping.samples = []
	grouping.spans = []
})

describe("ErrorsService.runTick grouping keys", () => {
	const H1 = "5000000000000000001"
	const H2 = "5000000000000000002"
	const H3 = "5000000000000000003"
	const MESSAGE = "Site is unavailable under current access"
	/** One tagged error, thrown from a different bundle chunk per hash. */
	const sample = (fingerprintHash: string, chunk: string) => ({
		fingerprintHash,
		serviceName: "checkout-api",
		serviceVersion: "",
		timestamp: formatWarehouseDateTime(TICK_MS - 90_000),
		traceId: `trace-${fingerprintHash}`,
		spanId: `span-${fingerprintHash}`,
		exceptionType: "SiteUnavailable",
		statusMessage: MESSAGE,
		exceptionStacktrace: `SiteUnavailable: ${MESSAGE}\n    at Hr (dist/assets/${chunk}.js:12:40)`,
	})
	const span = (fingerprintHash: string, fingerprint = "") => ({
		traceId: `trace-${fingerprintHash}`,
		spanId: `span-${fingerprintHash}`,
		spanName: "SiteHosting.resolve",
		spanKind: "Internal",
		spanFingerprint: fingerprint,
		eventsName: '["exception"]',
		eventsAttributes: "[{}]",
	})
	const row = (fingerprintHash: string, count: number) =>
		scanRow({ fingerprintHash, exceptionType: "SiteUnavailable", exceptionMessage: MESSAGE, count })
	const aliasesOf = Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueFingerprints)
					.select("fingerprintHash", "issueId", "source")
					.where(($) => [$.orgId.eq(ORG)])
					.orderBy(["fingerprintHash", "asc"]),
			),
		)
	})

	it.effect("two new hashes of one tagged error in a window open one issue", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const issues = yield* loadIssuesByFingerprint(H1)
			assert.lengthOf(issues, 1)
			const [issue] = issues
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 5)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H2, issueId: issue.id, source: "group" },
			])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a later hash sharing the key joins the issue somebody is working", () => {
		let rows = [row(H1, 2)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H1), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick
			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.isDefined(issue)

			rows = [row(H3, 4)]
			yield* TestClock.setTime(TICK_MS + 60_000)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H3), 0)
			assert.strictEqual((yield* loadIssueById(issue.id)).occurrenceCount, 6)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H3, issueId: issue.id, source: "group" },
			])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("issues a key unites fold into the one being worked", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const triaged = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(triaged, {
				fingerprintHash: H1,
				exceptionType: "SiteUnavailable",
				occurrenceCount: 10,
			})
			yield* seedIssue(worked, {
				fingerprintHash: H2,
				exceptionType: "SiteUnavailable",
				workflowState: "in_progress",
				occurrenceCount: 2,
			})
			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(triaged)).mergedIntoIssueId, worked)
			assert.strictEqual((yield* loadIssueById(worked)).workflowState, "in_progress")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a maple.fingerprint key keeps a hash out of the type-and-message group", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2, "tenant-acme")]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
			assert.deepStrictEqual(yield* aliasesOf, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a hash whose span cannot be read is not grouped", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
			assert.deepStrictEqual(yield* aliasesOf, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an org merge rule joins errors the default key keeps apart", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [
				sample(H1, "design-access-BaWgZTwa"),
				{
					...sample(H2, "portal-native-VejMLjva"),
					exceptionType: "PortalUnavailable",
					statusMessage: "Portal unavailable",
				},
			]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorGroupingConfigs).values({
						orgId: ORG,
						rulesJson: [
							new OrgGroupingRule({
								id: "unavailable",
								kind: "merge",
								message: "*unavailable*",
							}),
						],
						updatedAt: TICK_MS,
						updatedBy: null,
					}),
				),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a grouping key never folds an ignored issue into a live one", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const ignored = asIssueId(randomUUID())
			const live = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: H1,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* seedIssue(live, { fingerprintHash: H2, exceptionType: "SiteUnavailable" })
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(ignored)).workflowState, "wontfix")
			assert.isNull((yield* loadIssueById(live)).mergedIntoIssueId)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("live issues sharing a key still fold when a settled one shares it too", () => {
		const rows = [row(H1, 1), row(H2, 1), row(H3, 1)]
		return Effect.gen(function* () {
			grouping.samples = [
				sample(H1, "design-access-BaWgZTwa"),
				sample(H2, "portal-native-VejMLjva"),
				sample(H3, "billing-C9EyLIyc"),
			]
			grouping.spans = [span(H1), span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const a = asIssueId(randomUUID())
			const b = asIssueId(randomUUID())
			const fixed = asIssueId(randomUUID())
			yield* seedIssue(a, { fingerprintHash: H1, exceptionType: "SiteUnavailable", occurrenceCount: 5 })
			yield* seedIssue(b, { fingerprintHash: H2, exceptionType: "SiteUnavailable", occurrenceCount: 1 })
			yield* seedIssue(fixed, {
				fingerprintHash: H3,
				exceptionType: "SiteUnavailable",
				workflowState: "done",
			})
			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(b)).mergedIntoIssueId, a)
			assert.isNull((yield* loadIssueById(fixed)).mergedIntoIssueId)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a bumped hash never folds a settled issue it reached only through the key", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H2, 1), row(H3, 1)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const carried = asIssueId(randomUUID())
			const ignored = asIssueId(randomUUID())
			yield* seedIssue(carried, { fingerprintHash: OLD, exceptionType: "SiteUnavailable" })
			yield* seedIssue(ignored, {
				fingerprintHash: H3,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(ignored)).workflowState, "wontfix")
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("an ignored issue carried across a bump is not folded into a live sibling", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H2, 1), row(H3, 1)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const ignored = asIssueId(randomUUID())
			const live = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: OLD,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* seedIssue(live, { fingerprintHash: H3, exceptionType: "SiteUnavailable" })
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(ignored)).workflowState, "wontfix")
			assert.isNull((yield* loadIssueById(live)).mergedIntoIssueId)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("hashes that each own an issue are never folded as new peers", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const live = asIssueId(randomUUID())
			const ignored = asIssueId(randomUUID())
			yield* seedIssue(live, {
				fingerprintHash: H2,
				exceptionType: "SiteUnavailable",
				occurrenceCount: 5,
			})
			yield* seedIssue(ignored, {
				fingerprintHash: H1,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
				occurrenceCount: 5,
			})
			yield* errors.runTick

			// The live issue keeps its occurrence; the ignored one stays suppressed, as before.
			assert.strictEqual((yield* loadIssueById(live)).occurrenceCount, 6)
			assert.strictEqual((yield* loadIssueById(ignored)).occurrenceCount, 5)
			assert.deepStrictEqual(yield* aliasesOf, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a follower's buffered occurrences move to the issue its group opens", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorFingerprintCandidates).values({
						orgId: ORG,
						fingerprintHash: H2,
						serviceName: "checkout-api",
						exceptionType: "SiteUnavailable",
						exceptionMessage: MESSAGE,
						topFrame: "",
						occurrenceCount: 2,
						firstSeenAt: TICK_MS - 600_000,
						lastSeenAt: TICK_MS - 300_000,
						updatedAt: TICK_MS - 300_000,
					}),
				),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.strictEqual(issue?.occurrenceCount, 4)
			const left = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select("fingerprintHash")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(left, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an ignored issue on a bump's lineage keeps its fold, whatever key peers are worked", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H2, 1), row(H3, 1)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const ignored = asIssueId(randomUUID())
			const fresh = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: OLD,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* seedIssue(fresh, { fingerprintHash: H2, exceptionType: "SiteUnavailable" })
			yield* seedIssue(worked, {
				fingerprintHash: H3,
				exceptionType: "SiteUnavailable",
				workflowState: "in_progress",
			})
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.isNull((yield* loadIssueById(worked)).mergedIntoIssueId)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a sibling still buffered from an earlier window leads the group its next peer joins", () => {
		const rows = [row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H2)]
			const database = yield* Database
			const earlier = sample(H1, "design-access-BaWgZTwa")
			yield* database.execute((db) =>
				Effect.all([
					db.run(
						PG.insertInto(ErrorFingerprintCandidates).values({
							orgId: ORG,
							fingerprintHash: H1,
							serviceName: "checkout-api",
							exceptionType: "SiteUnavailable",
							exceptionMessage: MESSAGE,
							topFrame: "",
							occurrenceCount: 1,
							firstSeenAt: TICK_MS - 600_000,
							lastSeenAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
					db.run(
						PG.insertInto(ErrorGroupingKeys).values({
							orgId: ORG,
							fingerprintHash: H1,
							groupingKey: groupingKey({
								serviceName: earlier.serviceName,
								exceptionType: earlier.exceptionType,
								statusMessage: earlier.statusMessage,
								exceptionStacktrace: earlier.exceptionStacktrace,
								span: { kind: "Internal", name: "SiteHosting.resolve" },
							}),
							keyVersion: GROUPING_KEY_VERSION,
							rule: "type-message",
							createdAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
				]),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 2)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H2, issueId: issue.id, source: "group" },
			])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a buffered sibling that follows a later leader brings its count and alias along", () => {
		const rows = [row(H1, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "portal-native-VejMLjva")]
			grouping.spans = [span(H1)]
			const database = yield* Database
			const earlier = sample(H2, "design-access-BaWgZTwa")
			yield* database.execute((db) =>
				Effect.all([
					db.run(
						PG.insertInto(ErrorFingerprintCandidates).values({
							orgId: ORG,
							fingerprintHash: H2,
							serviceName: "checkout-api",
							exceptionType: "SiteUnavailable",
							exceptionMessage: MESSAGE,
							topFrame: "",
							occurrenceCount: 1,
							firstSeenAt: TICK_MS - 600_000,
							lastSeenAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
					db.run(
						PG.insertInto(ErrorGroupingKeys).values({
							orgId: ORG,
							fingerprintHash: H2,
							groupingKey: groupingKey({
								serviceName: earlier.serviceName,
								exceptionType: earlier.exceptionType,
								statusMessage: earlier.statusMessage,
								exceptionStacktrace: earlier.exceptionStacktrace,
								span: { kind: "Internal", name: "SiteHosting.resolve" },
							}),
							keyVersion: GROUPING_KEY_VERSION,
							rule: "type-message",
							createdAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
				]),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 2)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H2, issueId: issue.id, source: "group" },
			])
			const left = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select("fingerprintHash")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(left, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a hash whose previous version was pinned stays out of groups after a bump", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H1, 2), row(H2, 3)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) => pinGroupingKeys(db, ORG, [OLD], TICK_MS))
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a pinned hash is never grouped again", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) => pinGroupingKeys(db, ORG, [H2], TICK_MS))
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})
})
