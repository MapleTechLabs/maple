import { AlertDeliveryEventDocument, AlertDestinationDocument, AlertRuleDocument } from "@maple/domain/http"
import { Array as Arr, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { buildDiagnosis } from "./diagnosis"

const DESTINATION_ID = "00000000-0000-4000-8000-00000000dddd"
const NOW = Date.parse("2026-10-15T15:00:00.000Z")

const makeRule = () =>
	Schema.decodeSync(AlertRuleDocument)({
		id: "00000000-0000-4000-8000-00000000000a",
		name: "High error rate",
		notes: null,
		notificationTemplate: null,
		enabled: true,
		severity: "critical",
		serviceNames: [],
		excludeServiceNames: [],
		environments: [],
		tags: [],
		groupBy: null,
		signalType: "error_rate",
		comparator: "gt",
		threshold: 0.05,
		thresholdUpper: null,
		windowMinutes: 5,
		minimumSampleCount: 0,
		consecutiveBreachesRequired: 1,
		breachesOutOf: null,
		evaluationIntervalMinutes: null,
		thresholds: [
			{
				severity: "critical",
				value: 0.05,
				upper: null,
				recoveryValue: null,
				destinationIds: [DESTINATION_ID],
			},
		],
		consecutiveHealthyRequired: 1,
		renotifyIntervalMinutes: 30,
		apdexThresholdMs: null,
		queryBuilderDraft: null,
		rawQuerySql: null,
		rawQueryReducer: null,
		noDataBehavior: "skip",
		lastEvaluationError: null,
		lastEvaluationErrorKind: null,
		slowedIntervalMinutes: null,
		slowedAt: null,
		lastEvaluatedAt: "2026-10-15T14:59:00.000Z",
		lastScheduledAt: "2026-10-15T14:59:00.000Z",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		createdBy: "user_test",
		updatedBy: "user_test",
		destinationIds: [DESTINATION_ID],
	})

const destination = Schema.decodeSync(AlertDestinationDocument)({
	id: DESTINATION_ID,
	name: "Tickets",
	type: "linear",
	enabled: true,
	summary: "Platform",
	channelLabel: null,
	memberUserIds: null,
	lastTestedAt: null,
	lastTestError: null,
	createdAt: "2026-10-01T00:00:00.000Z",
	updatedAt: "2026-10-01T00:00:00.000Z",
})

const makeDelivery = (status: string, eventType: string, at: string, providerMessage: string | null) =>
	Schema.decodeUnknownSync(AlertDeliveryEventDocument)({
		id: "00000000-0000-4000-8000-0000000000e1",
		incidentId: null,
		ruleId: "00000000-0000-4000-8000-00000000000a",
		destinationId: DESTINATION_ID,
		destinationName: "Tickets",
		destinationType: "linear",
		deliveryKey: "key",
		eventType,
		attemptNumber: 1,
		status,
		scheduledAt: at,
		attemptedAt: at,
		providerMessage,
		providerReference: null,
		responseCode: null,
		errorMessage: null,
	})

const notificationStage = (deliveryEvents: ReadonlyArray<AlertDeliveryEventDocument>) =>
	Option.getOrUndefined(
		Arr.findFirst(
			buildDiagnosis({
				rule: makeRule(),
				states: [],
				checks: [],
				openIncidents: [],
				destinations: [destination],
				deliveryEvents,
				now: NOW,
				timeZone: "UTC",
			}),
			(stage) => stage.id === "notification",
		),
	)

describe("notification diagnosis", () => {
	const reminder = makeDelivery(
		"skipped",
		"renotify",
		"2026-10-15T14:50:00.000Z",
		"Skipped: Linear issues are not sent reminders",
	)

	it("does not call a destination that sent nothing delivering", () => {
		const stage = notificationStage([reminder])
		expect(stage?.status).toBe("unknown")
		expect(stage?.summary).toBe("No notifications sent yet")
		expect(stage?.evidence).toEqual([
			"Tickets: nothing sent (Skipped: Linear issues are not sent reminders)",
		])
	})

	it("judges a destination by its last send, not by a reminder or all-clear it does not take", () => {
		const page = makeDelivery("success", "trigger", "2026-10-15T14:20:00.000Z", "Opened Linear issue")
		expect(notificationStage([reminder, page])?.status).toBe("pass")
		const allClear = makeDelivery("skipped", "resolve", "2026-10-15T14:55:00.000Z", "Skipped: off")
		expect(notificationStage([allClear, reminder, page])?.status).toBe("pass")
	})

	it("stops calling a destination delivering once it skips pages", () => {
		const old = makeDelivery("success", "trigger", "2026-10-08T14:20:00.000Z", "Delivered")
		const skipped = makeDelivery("skipped", "trigger", "2026-10-15T14:20:00.000Z", "Skipped: off")
		expect(notificationStage([skipped, old])?.status).toBe("unknown")
	})
})
