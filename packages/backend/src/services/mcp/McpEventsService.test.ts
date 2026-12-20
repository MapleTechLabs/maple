import { describe, expect, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidents, Deployments, ErrorIssueEvents, ErrorIssues } from "@maple/db/tables"
import {
	AlertIncidentId,
	AlertRuleId,
	DeploymentId,
	ErrorIssueEventId,
	ErrorIssueId,
	OrgId,
} from "@maple/primitives"
import { Number as Num, Array as Arr, Effect, Layer, Schema } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import { McpEventsService } from "./McpEventsService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_events_test")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_events_other")
const RULE_A = Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000001")
const RULE_B = Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000002")

const asIncidentId = (value: string) => Schema.decodeSync(AlertIncidentId)(value)
const asIssueId = (value: string) => Schema.decodeSync(ErrorIssueId)(value)
const asIssueEventId = (value: string) => Schema.decodeSync(ErrorIssueEventId)(value)
const asDeploymentId = (value: string) => Schema.decodeSync(DeploymentId)(value)

const T0 = 1_780_000_000_000

describe("McpEventsService", () => {
	it.effect(
		"polls alert.triggered and alert.resolved with tie-breaking, filters, and org isolation",
		() => {
			const db = freshDb()
			return Effect.gen(function* () {
				const database = yield* Database
				const service = yield* McpEventsService

				yield* database.execute((conn) =>
					conn.run(
						PG.insertInto(AlertIncidents).values([
							{
								id: asIncidentId("00000000-0000-4000-8000-000000000101"),
								orgId: ORG,
								ruleId: RULE_A,
								incidentKey: "inc-1",
								ruleName: "Checkout latency",
								groupKey: "checkout",
								signalType: "latency",
								severity: "critical",
								status: "resolved",
								comparator: "gt",
								threshold: 500,
								lastObservedValue: 820,
								labelsJson: { service: "checkout", environment: "production" },
								firstTriggeredAt: Num.sum(T0, 1_000),
								lastTriggeredAt: Num.sum(T0, 1_000),
								resolvedAt: Num.sum(T0, 5_000),
								dedupeKey: "dedupe-1",
								createdAt: Num.sum(T0, 1_000),
								updatedAt: Num.sum(T0, 5_000),
							},
							{
								id: asIncidentId("00000000-0000-4000-8000-000000000102"),
								orgId: ORG,
								ruleId: RULE_A,
								incidentKey: "inc-2",
								ruleName: "Checkout latency",
								groupKey: "checkout",
								signalType: "latency",
								severity: "critical",
								status: "open",
								comparator: "gt",
								threshold: 500,
								lastObservedValue: 910,
								labelsJson: { service: "checkout", environment: "production" },
								firstTriggeredAt: Num.sum(T0, 1_000),
								lastTriggeredAt: Num.sum(T0, 1_000),
								resolvedAt: null,
								dedupeKey: "dedupe-2",
								createdAt: Num.sum(T0, 1_000),
								updatedAt: Num.sum(T0, 1_000),
							},
							{
								id: asIncidentId("00000000-0000-4000-8000-000000000103"),
								orgId: ORG,
								ruleId: RULE_B,
								incidentKey: "inc-3",
								ruleName: "Billing errors",
								groupKey: "billing",
								signalType: "error_rate",
								severity: "warning",
								status: "open",
								comparator: "gt",
								threshold: 5,
								lastObservedValue: 8,
								labelsJson: { service: "billing" },
								firstTriggeredAt: Num.sum(T0, 2_000),
								lastTriggeredAt: Num.sum(T0, 2_000),
								resolvedAt: null,
								dedupeKey: "dedupe-3",
								createdAt: Num.sum(T0, 2_000),
								updatedAt: Num.sum(T0, 2_000),
							},
							{
								id: asIncidentId("00000000-0000-4000-8000-000000000199"),
								orgId: OTHER_ORG,
								ruleId: RULE_A,
								incidentKey: "inc-other",
								ruleName: "Other org",
								groupKey: "checkout",
								signalType: "latency",
								severity: "critical",
								status: "open",
								comparator: "gt",
								threshold: 500,
								firstTriggeredAt: Num.sum(T0, 1_500),
								lastTriggeredAt: Num.sum(T0, 1_500),
								resolvedAt: null,
								dedupeKey: "dedupe-other",
								createdAt: Num.sum(T0, 1_500),
								updatedAt: Num.sum(T0, 1_500),
							},
						]),
					),
				)

				const page1 = yield* service.pollAlertTriggered(
					ORG,
					{ afterMs: T0, afterId: "", inclusive: false },
					1,
					{ severity: "critical", service: "checkout" },
				)
				expect(page1.hasMore).toBe(true)
				expect(Arr.map(page1.items, (item) => item.incidentId)).toEqual([
					"00000000-0000-4000-8000-000000000101",
				])

				const first = page1.items[0]
				expect(first).toBeDefined()
				if (!first) return

				// Same-timestamp tie-breaking advances past `101` to `102` without duplicating `101`.
				const page2 = yield* service.pollAlertTriggered(
					ORG,
					{ afterMs: first.timestampMs, afterId: first.rowId, inclusive: false },
					10,
					{ severity: "critical", service: "checkout" },
				)
				expect(page2.hasMore).toBe(false)
				expect(Arr.map(page2.items, (item) => item.incidentId)).toEqual([
					"00000000-0000-4000-8000-000000000102",
				])

				const resolved = yield* service.pollAlertResolved(
					ORG,
					{ afterMs: T0, afterId: "", inclusive: false },
					10,
					{ ruleId: RULE_A },
				)
				expect(resolved.hasMore).toBe(false)
				expect(Arr.map(resolved.items, (item) => item.incidentId)).toEqual([
					"00000000-0000-4000-8000-000000000101",
				])
			}).pipe(Effect.provide(McpEventsService.layer.pipe(Layer.provideMerge(db.layer))))
		},
	)

	it.effect(
		"polls error_issue.created, error_issue.regressed, and deployment.recorded with filters",
		() => {
			const db = freshDb()
			return Effect.gen(function* () {
				const database = yield* Database
				const service = yield* McpEventsService

				const issueA = asIssueId("00000000-0000-4000-8000-000000000201")
				const issueB = asIssueId("00000000-0000-4000-8000-000000000202")
				yield* database.execute((conn) =>
					conn.run(
						PG.insertInto(ErrorIssues).values([
							{
								id: issueA,
								orgId: ORG,
								kind: "error",
								fingerprintHash: "fp-a",
								serviceName: "api",
								exceptionType: "TypeError",
								exceptionMessage: "Cannot read properties of undefined",
								topFrame: "src/index.ts:10",
								workflowState: "regressed",
								severity: "high",
								priority: 1,
								occurrenceCount: 14,
								firstSeenAt: Num.sum(T0, 1_000),
								lastSeenAt: Num.sum(T0, 4_000),
								createdAt: Num.sum(T0, 1_000),
								updatedAt: Num.sum(T0, 4_000),
							},
							{
								id: issueB,
								orgId: ORG,
								kind: "error",
								fingerprintHash: "fp-b",
								serviceName: "worker",
								exceptionType: "RangeError",
								exceptionMessage: "Invalid count",
								topFrame: "src/worker.ts:8",
								workflowState: "triage",
								severity: "low",
								priority: 4,
								occurrenceCount: 2,
								firstSeenAt: Num.sum(T0, 2_000),
								lastSeenAt: Num.sum(T0, 2_000),
								createdAt: Num.sum(T0, 2_000),
								updatedAt: Num.sum(T0, 2_000),
							},
						]),
					),
				)
				yield* database.execute((conn) =>
					conn.run(
						PG.insertInto(ErrorIssueEvents).values([
							{
								id: asIssueEventId("00000000-0000-4000-8000-000000000301"),
								orgId: ORG,
								issueId: issueA,
								type: "created",
								fromState: null,
								toState: "triage",
								payloadJson: {},
								createdAt: Num.sum(T0, 1_000),
							},
							{
								id: asIssueEventId("00000000-0000-4000-8000-000000000302"),
								orgId: ORG,
								issueId: issueB,
								type: "created",
								fromState: null,
								toState: "triage",
								payloadJson: {},
								createdAt: Num.sum(T0, 2_000),
							},
							{
								id: asIssueEventId("00000000-0000-4000-8000-000000000303"),
								orgId: ORG,
								issueId: issueA,
								type: "regression",
								fromState: "done",
								toState: "regressed",
								payloadJson: {},
								createdAt: Num.sum(T0, 4_000),
							},
						]),
					),
				)
				yield* database.execute((conn) =>
					conn.run(
						PG.insertInto(Deployments).values([
							{
								id: asDeploymentId("00000000-0000-4000-8000-000000000401"),
								orgId: ORG,
								stack: "maple",
								stage: "prd",
								environment: "production",
								release: "sha-123",
								services: ["api", "ai"],
								outcome: "succeeded",
								actor: "ci-bot",
								ciUrl: "https://ci.example.com/1",
								resourceCount: 12,
								edgeCount: 5,
								startedAt: Num.sum(T0, 2_500),
								finishedAt: Num.sum(T0, 3_000),
								createdAt: Num.sum(T0, 3_000),
							},
						]),
					),
				)

				const created = yield* service.pollErrorIssueEvents(
					ORG,
					"created",
					{ afterMs: T0, afterId: "", inclusive: false },
					10,
					{ service: "api", severity: "high" },
				)
				expect(Arr.map(created.items, (item) => item.issueId)).toEqual([issueA])

				const regressed = yield* service.pollErrorIssueEvents(
					ORG,
					"regression",
					{ afterMs: T0, afterId: "", inclusive: false },
					10,
					{},
				)
				expect(
					Arr.map(regressed.items, (item) => ({ issueId: item.issueId, from: item.fromState })),
				).toEqual([{ issueId: issueA, from: "done" }])

				const deployments = yield* service.pollDeployments(
					ORG,
					{ afterMs: T0, afterId: "", inclusive: false },
					10,
					{ service: "ai", outcome: "succeeded" },
				)
				expect(Arr.map(deployments.items, (item) => item.release)).toEqual(["sha-123"])
			}).pipe(Effect.provide(McpEventsService.layer.pipe(Layer.provideMerge(db.layer))))
		},
	)
})
