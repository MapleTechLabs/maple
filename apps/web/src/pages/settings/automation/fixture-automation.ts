/** The Automation tab's fixtures: an escalation policy, two destinations, recent deliveries and grouping rules. */
import {
	AlertDestinationDocument,
	ErrorNotificationPolicyDocument,
	EscalationPolicyEvaluationDocument,
	GroupingConfigDocument,
	IssueEscalationAttemptsResponse,
	IssueEscalationPolicyDocument,
} from "@maple/domain/http"
import { Schema } from "effect"

const SLACK = "8f3a1c2e-5b7d-4e9f-a1c3-2d4e6f8a0b1c"
const EMAIL = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e"

export const errorNotificationPolicy = (enabled = true) =>
	Schema.decodeSync(ErrorNotificationPolicyDocument)({
		enabled,
		destinationIds: [SLACK],
		environmentRoutes: [
			{ environments: ["qa"], destinationIds: [EMAIL] },
			{ environments: ["uat", "prod"], destinationIds: [SLACK] },
		],
		environments: [],
		excludeEnvironments: ["preview-*"],
		serviceNames: [],
		excludeServiceNames: [],
		notifyOnFirstSeen: false,
		notifyOnRegression: true,
		notifyOnResolve: false,
		notifyOnTransitionInReview: false,
		notifyOnTransitionDone: false,
		notifyOnClaim: false,
		minOccurrenceCount: 1,
		severity: "warning",
		updatedAt: "2026-11-20T09:30:00.000Z",
		updatedBy: "user_fixture",
	})

export const escalationPolicy = (enabled = true) =>
	Schema.decodeSync(IssueEscalationPolicyDocument)({
		enabled,
		rules: [
			{ severity: "critical", destinationIds: [SLACK, EMAIL] },
			{ severity: "high", destinationIds: [SLACK], minConfidence: "medium" },
		],
		updatedAt: "2026-11-19T10:00:00.000Z",
		updatedBy: null,
	})

const destination = (id: string, name: string, type: string) => ({
	id,
	name,
	type,
	enabled: true,
	summary: name,
	channelLabel: null,
	memberUserIds: null,
	lastTestedAt: null,
	lastTestError: null,
	createdAt: "2026-11-01T10:00:00.000Z",
	updatedAt: "2026-11-01T10:00:00.000Z",
})

export const escalationDestinations = () =>
	Schema.decodeUnknownSync(Schema.Array(AlertDestinationDocument))([
		destination(SLACK, "#incidents", "discord"),
		destination(EMAIL, "On-call webhook", "webhook"),
	])

export const escalationAttempts = (count = 2) =>
	Schema.decodeUnknownSync(IssueEscalationAttemptsResponse)({
		attempts: [
			{
				id: "2a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
				issueId: "3a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
				investigationId: null,
				severity: "critical",
				source: "ai",
				reason: "severity_set",
				status: "sent",
				attempts: 1,
				skipReason: null,
				deliveries: [
					{ destinationId: SLACK, destinationName: "#incidents", status: "delivered", error: null },
				],
				createdAt: "2026-11-20T09:00:00.000Z",
				processedAt: "2026-11-20T09:00:02.000Z",
			},
			{
				id: "4a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
				issueId: "5a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
				investigationId: null,
				severity: "low",
				source: "manual",
				reason: "severity_escalated",
				status: "skipped",
				attempts: 0,
				skipReason: "no_destinations_for_severity",
				deliveries: [],
				createdAt: "2026-11-19T15:00:00.000Z",
				processedAt: null,
			},
		].slice(0, count),
	})

export const escalationDecision = () =>
	Schema.decodeSync(EscalationPolicyEvaluationDocument)({
		outcome: "route",
		destinationIds: [SLACK],
		skipReason: null,
	})

export const groupingRules = (count = 2) =>
	Schema.decodeUnknownSync(GroupingConfigDocument)({
		rules: [
			{
				id: "rule-1",
				kind: "merge",
				service: "subscriptions-api",
				message: "*reading 'plan*",
				title: "Plan lookups",
			},
			{ id: "rule-2", kind: "library-frames", frame: "*node_modules/@acme/http/*" },
		].slice(0, count),
		updatedAt: "2026-11-20T09:30:00.000Z",
	})
