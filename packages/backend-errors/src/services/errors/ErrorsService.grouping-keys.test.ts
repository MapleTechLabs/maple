import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorGroupingConfigs } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { ErrorsService } from "./ErrorsService"

import { OrgGroupingRule } from "@maple/domain/tinybird/grouping-rules"

import { formatWarehouseDateTime } from "@maple/query-engine"
import {
	grouping,
	makeErrorsLayer,
	ORG,
	seedIngestKey,
	TICK_MS,
	scanRow,
	loadIssuesByFingerprint,
	createdDbs,
} from "./errors-service-test-support"
import { cleanupTestDbs } from "@maple/backend-testing/test-pglite"

afterEach(() => cleanupTestDbs(createdDbs))
afterEach(() => {
	grouping.samples = []
	grouping.spans = []
})

describe("ErrorsService.runTick grouping keys", () => {
	const H1 = "5000000000000000001"
	const H2 = "5000000000000000002"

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
})
