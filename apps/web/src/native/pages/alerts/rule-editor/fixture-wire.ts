/** The rule editor's wire fixtures: saved rules and the previews the API answers, for tests and the lab. */
import { AlertRulePreviewResponse } from "@maple/domain/http"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import { Array as Arr, Schema } from "effect"
import { chainUuid } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { DESTINATION_ID, destinationRow, ruleRow } from "../../../../page/kit/alert-test-rows"

const MIN = 60_000

/** The id a fresh draft's query takes (`crypto.randomUUID()` in the app). */
export const DRAFT_ID = "6f1c2e3a-0000-4000-8000-000000000001"

export const CHAT_DESTINATION: AlertDestinationRow = destinationRow({
	name: "Checkout on-call",
	type: "chat",
	config_json: { summary: "Slack · acme", channelLabel: "#checkout-oncall" },
})

/** A saved error rate rule on checkout-api, two tiers, the critical one starting a chain. */
export const ERROR_RATE_RULE = ruleRow(2, {
	name: "Checkout error rate",
	notes: "Pages the checkout team. Runbook: wiki/checkout/errors",
	signal_type: "error_rate",
	service_names_json: ["checkout-api"],
	environments_json: ["production"],
	tags_json: ["checkout", "tier-1"],
	severity: "warning",
	threshold: 0.05,
	thresholds_json: [
		{
			severity: "warning",
			value: 0.05,
			upper: null,
			recoveryValue: null,
			destinationIds: [DESTINATION_ID],
		},
		{
			severity: "critical",
			value: 0.1,
			upper: null,
			recoveryValue: null,
			destinationIds: [],
			escalationChainId: chainUuid(1),
		},
	],
	consecutive_breaches_required: 3,
})

const decodePreview = Schema.decodeUnknownSync(AlertRulePreviewResponse)

/** A window in epoch ms. */
export type WindowMs = Readonly<{ min: number; max: number }>

/** The preview window's error rate around 2%, with `bursts` over the 5% line. */
export const previewOf = (
	window: WindowMs,
	bursts: ReadonlyArray<Readonly<{ from: number; to: number }>> = [
		{ from: 0.36, to: 0.38 },
		{ from: 0.75, to: 0.76 },
	],
): AlertRulePreviewResponse => {
	const bucketMs = 30 * MIN
	const count = Math.max(1, Math.floor((window.max - window.min) / bucketMs))
	const spans = Arr.map(bursts, (burst) => ({
		from: Math.round(count * burst.from),
		to: Math.round(count * burst.to),
	}))
	const points = Arr.map(Arr.range(0, count - 1), (i) => {
		const isBurst = Arr.some(spans, (burst) => i >= burst.from && i < burst.to)
		const value = isBurst ? 0.072 + Math.sin(i) * 0.008 : 0.02 + Math.sin(i * 0.7) * 0.006
		const point = { bucket: new Date(window.min + i * bucketMs).toISOString(), value, sampleCount: 300 }
		return value > 0.05
			? { ...point, status: "breached", level: "warning" }
			: { ...point, status: "healthy" }
	})
	return decodePreview({
		bucketSeconds: bucketMs / 1000,
		windowMinutes: 5,
		threshold: 0.05,
		thresholdUpper: null,
		thresholds: [
			{ severity: "warning", value: 0.05, upper: null, recoveryValue: null, destinationIds: [] },
		],
		comparator: "gt",
		truncatedToStart: null,
		series: [{ groupKey: "all", points }],
		wouldFire: Arr.map(spans, (burst) => ({
			groupKey: "all",
			start: new Date(window.min + burst.from * bucketMs).toISOString(),
			end: new Date(window.min + burst.to * bucketMs).toISOString(),
			severity: "warning",
		})),
	})
}

/** A raw SQL preview with no series, timed at `elapsedMs` against 1-minute checks. */
export const timedPreview = (elapsedMs: number): AlertRulePreviewResponse =>
	decodePreview({
		bucketSeconds: 300,
		windowMinutes: 5,
		threshold: 5,
		thresholdUpper: null,
		thresholds: [{ severity: "warning", value: 5, upper: null, recoveryValue: null, destinationIds: [] }],
		comparator: "gt",
		truncatedToStart: null,
		series: [],
		wouldFire: [],
		queryTiming: {
			elapsedMs,
			failure: null,
			probeLimitMs: 25_000,
			intervalMinutes: 1,
			limitMs: 5_000,
			fitsIntervalMinutes: elapsedMs <= 4_000 ? [1, 5, 10, 15, 30, 60] : [5, 10, 15, 30, 60],
		},
	})
