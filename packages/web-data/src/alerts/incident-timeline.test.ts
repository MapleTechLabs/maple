import { AlertDeliveryEventDocument, AlertIncidentDocument } from "@maple/domain/http"
import { V2AlertIncidentEvent } from "@maple/domain/http/v2"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { acknowledgedSummary, buildIncidentTimeline, timeToAcknowledge } from "./incident-timeline"

const decodeIncident = Schema.decodeUnknownSync(AlertIncidentDocument)
const decodeDelivery = Schema.decodeUnknownSync(AlertDeliveryEventDocument)

const INCIDENT_ID = "00000000-0000-4000-8000-0000000000f1"
const RULE_ID = "00000000-0000-4000-8000-00000000000a"

function makeIncident(overrides: Record<string, unknown> = {}): AlertIncidentDocument {
	return decodeIncident({
		id: INCIDENT_ID,
		ruleId: RULE_ID,
		ruleName: "High error rate",
		groupKey: "checkout",
		signalType: "error_rate",
		severity: "critical",
		status: "open",
		comparator: "gt",
		threshold: 0.05,
		thresholdUpper: null,
		peakSeverity: null,
		firstTriggeredAt: "2026-10-15T14:14:00.000Z",
		lastTriggeredAt: "2026-10-15T14:30:00.000Z",
		resolvedAt: null,
		lastObservedValue: 0.084,
		lastSampleCount: 100,
		dedupeKey: "dedupe",
		lastDeliveredEventType: "trigger",
		lastNotifiedAt: "2026-10-15T14:14:05.000Z",
		holdReason: null,
		heldSince: null,
		acknowledgedAt: null,
		acknowledgedByUserId: null,
		acknowledgedByName: null,
		acknowledgedVia: null,
		firstAcknowledgedAt: null,
		errorIssueId: null,
		silenceId: null,
		silencedAt: null,
		...overrides,
	})
}

function makeDelivery(overrides: Record<string, unknown> = {}): AlertDeliveryEventDocument {
	return decodeDelivery({
		id: "00000000-0000-4000-8000-0000000000e1",
		incidentId: INCIDENT_ID,
		ruleId: RULE_ID,
		destinationId: "00000000-0000-4000-8000-00000000dddd",
		destinationName: "#alerts",
		destinationType: "discord",
		deliveryKey: "key",
		eventType: "trigger",
		attemptNumber: 1,
		status: "success",
		scheduledAt: "2026-10-15T14:14:02.000Z",
		attemptedAt: "2026-10-15T14:14:03.000Z",
		providerMessage: null,
		providerReference: null,
		responseCode: 200,
		errorMessage: null,
		...overrides,
	})
}

const decodeActivity = Schema.decodeUnknownSync(V2AlertIncidentEvent)

const makeActivity = (overrides: Record<string, unknown>): V2AlertIncidentEvent =>
	decodeActivity({
		id: "evt_tC4d9V79DCDzgbGKhAnff9",
		object: "alert_incident_event",
		incident_id: "inc_tC4d9V79DCDzgbGKhAnff9",
		type: "acknowledged",
		actor: { user_id: "user_dana", name: "Dana Kim" },
		source: "slack",
		created_at: "2026-10-15T14:20:00.000Z",
		...overrides,
	})

const build = (
	incident: AlertIncidentDocument,
	deliveries: ReadonlyArray<AlertDeliveryEventDocument> = [],
	activity: ReadonlyArray<V2AlertIncidentEvent> = [],
) =>
	buildIncidentTimeline({
		incident,
		rule: null,
		deliveries,
		activity,
		investigation: null,
		renotifyIntervalMinutes: 30,
		destinationTypeLabel: (type) => type,
	})

describe("buildIncidentTimeline", () => {
	it("opens a resolved SLO incident at its tier factor, not the healthy burn it ended on", () => {
		{
			const entries = build(
				makeIncident({
					ruleName: "SLO burn: Checkout API",
					signalType: "slo_burn_rate",
					comparator: "gte",
					threshold: 14.4,
					lastObservedValue: 0.3,
					groupKey: "__total__",
					status: "resolved",
					resolvedAt: "2026-10-15T15:00:00.000Z",
				}),
			)
			const opened = Arr.findFirst(entries, (entry) => entry.key === "opened")
			expect
				.soft(Option.getOrNull(Option.map(opened, (entry) => entry.detail)))
				.toBe("SLO burning its error budget at 14.4x or more")
		}
		{
			// opens an SLO's budget incident on the spent budget, with no burn factor or group
			const budget = (overrides: Record<string, unknown> = {}) =>
				makeIncident({
					ruleName: "SLO burn: Checkout API",
					signalType: "slo_burn_rate",
					severity: "warning",
					comparator: "gte",
					threshold: 1,
					lastObservedValue: 1.35,
					groupKey: "__slo_budget__",
					// What the scheduler stores on every budget incident.
					groupLabel: "Error budget",
					...overrides,
				})
			// The rule reminds every 30m; a spent budget reminds once a day whatever the rule says.
			expect
				.soft(
					Arr.map(build(budget()), (entry) => [
						entry.title,
						entry.detail,
						entry.tone,
						entry.pending,
					]),
				)
				.toEqual([
					["Incident opened", "The SLO's error budget is spent", "warn", false],
					[
						"Budget still spent",
						"135% of the error budget used · one reminder a day while open",
						"warn",
						true,
					],
				])
			expect
				.soft(
					Arr.map(
						build(
							budget({
								acknowledgedAt: "2026-10-15T14:20:00.000Z",
								acknowledgedByName: "Dana Kim",
								acknowledgedVia: "web",
								firstAcknowledgedAt: null,
							}),
						),
						(entry) => entry.detail,
					),
				)
				.toEqual([
					"The SLO's error budget is spent",
					"135% of the error budget used · reminders paused while acknowledged",
				])
			const resolved = build(
				budget({
					status: "resolved",
					resolvedAt: "2026-10-15T15:00:00.000Z",
					lastObservedValue: 0.9,
				}),
			)
			expect.soft(Arr.map(resolved, (entry) => [entry.title, entry.detail])).toEqual([
				["Incident opened", "The SLO's error budget is spent"],
				["Resolved", "After 46m"],
			])
		}
		{
			// keeps a burn incident of the same rule on its factor and its reminders
			const entries = build(
				makeIncident({
					ruleName: "SLO burn: Checkout API",
					signalType: "slo_burn_rate",
					comparator: "gte",
					threshold: 6,
					lastObservedValue: 7.3,
					groupKey: "__total__",
				}),
			)
			expect.soft(Arr.map(entries, (entry) => [entry.title, entry.detail, entry.tone])).toEqual([
				["Incident opened", "SLO burning its error budget at 6.0x or more", "crit"],
				["Still breaching", "Last value 7.3x · reminders every 30m while open", "crit"],
			])
		}
		{
			// orders the open, deliveries and current state chronologically
			const entries = build(makeIncident(), [
				makeDelivery({
					id: "00000000-0000-4000-8000-0000000000e2",
					eventType: "renotify",
					scheduledAt: "2026-10-15T14:24:00.000Z",
					attemptedAt: "2026-10-15T14:24:01.000Z",
				}),
				makeDelivery(),
			])
			expect
				.soft(Arr.map(entries, (entry) => entry.title))
				.toEqual(["Incident opened", "Notified #alerts", "Reminded #alerts", "Still breaching"])
			expect.soft(entries[0]?.detail).toBe("Error rate above 5.0% on checkout")
		}
		{
			// reports a failed delivery with its error
			const [, failed] = build(makeIncident(), [
				makeDelivery({ status: "failed", errorMessage: "webhook returned 500", responseCode: 500 }),
			])
			expect.soft(failed?.title).toBe("Could not notify #alerts")
			expect.soft(failed?.tone).toBe("crit")
			expect.soft(failed?.detail).toBe("discord · webhook returned 500")
		}
		{
			// names a page a silence held back
			const [, silenced] = build(makeIncident(), [makeDelivery({ status: "silenced" })])
			expect.soft(silenced?.title).toBe("Page to #alerts held back by a silence")
			expect.soft(silenced?.tone).toBe("neutral")
			expect.soft(silenced?.pending).toBe(false)
			const [, reminder] = build(makeIncident(), [
				makeDelivery({ status: "silenced", eventType: "renotify" }),
			])
			expect.soft(reminder?.title).toBe("Reminder to #alerts held back by a silence")
		}
		{
			// says a destination sent nothing, and why, instead of calling it notified
			const [, skipped] = build(makeIncident(), [
				makeDelivery({
					status: "skipped",
					eventType: "renotify",
					providerMessage: "Skipped: Linear issues are not sent reminders",
				}),
			])
			expect.soft(skipped?.title).toBe("Reminder to #alerts not sent")
			expect.soft(skipped?.tone).toBe("neutral")
			expect.soft(skipped?.detail).toBe("discord · Skipped: Linear issues are not sent reminders")
		}
	})

	it("ends a held incident on the hold instead of a breach", () => {
		{
			const entries = build(
				makeIncident({ holdReason: "no_data", heldSince: "2026-10-15T14:40:00.000Z" }),
			)
			expect.soft(entries.at(-1)?.title).toBe("Waiting on data")
			expect.soft(entries.at(-1)?.pending).toBe(true)
		}
		{
			// ends a resolved incident with its duration
			const entries = build(
				makeIncident({
					status: "resolved",
					resolvedAt: "2026-10-15T14:52:00.000Z",
					lastDeliveredEventType: "resolve",
				}),
			)
			expect.soft(entries.at(-1)).toMatchObject({ title: "Resolved", detail: "After 38m" })
		}
		{
			// puts Maple's reason for a resolve on the one Resolved row, with no second entry
			const entries = build(
				makeIncident({
					status: "resolved",
					resolvedAt: "2026-10-15T14:52:00.000Z",
					lastDeliveredEventType: "resolve",
				}),
				[],
				[
					makeActivity({
						type: "resolved",
						actor: null,
						source: null,
						detail: "Handed to alert flow Checkout, confirmed",
						created_at: "2026-10-15T14:52:00.000Z",
					}),
				],
			)
			expect.soft(Arr.filter(entries, (entry) => entry.title === "Resolved")).toEqual([
				expect.objectContaining({
					detail: "Handed to alert flow Checkout, confirmed · after 38m",
				}),
			])
		}
		{
			// places acknowledgements in order and pauses the reminder note while acknowledged
			const entries = build(
				makeIncident({
					acknowledgedAt: "2026-10-15T14:26:00.000Z",
					acknowledgedByName: "Dana Kim",
					acknowledgedVia: "web",
					firstAcknowledgedAt: null,
				}),
				[makeDelivery()],
				[
					makeActivity({}),
					makeActivity({
						id: "evt_tC4d9V79DCDzgbGKhAnffA",
						type: "unacknowledged",
						actor: { user_id: null, name: "sam" },
						source: "slack",
						created_at: "2026-10-15T14:22:00.000Z",
					}),
					makeActivity({
						id: "evt_tC4d9V79DCDzgbGKhAnffB",
						actor: { user_id: "user_dana", name: null },
						source: "mcp",
						created_at: "2026-10-15T14:26:00.000Z",
					}),
				],
			)
			expect
				.soft(Arr.map(entries, (entry) => entry.title))
				.toEqual([
					"Incident opened",
					"Notified #alerts",
					"Acknowledged by Dana Kim",
					"Unacknowledged by sam",
					"Acknowledged by an agent over MCP",
					"Still breaching",
				])
			expect.soft(entries[2]?.detail).toBe("From Slack · reminders paused")
			expect.soft(entries.at(-1)?.detail).toBe("Last value 8.4% · reminders paused while acknowledged")
		}
		{
			// explains an acknowledgement the escalation cleared
			const entries = build(
				makeIncident(),
				[],
				[
					makeActivity({
						type: "ack_cleared",
						actor: null,
						source: null,
						created_at: "2026-10-15T14:28:00.000Z",
					}),
				],
			)
			expect.soft(entries[1]).toMatchObject({ title: "Acknowledgement cleared", tone: "warn" })
			expect.soft(entries.at(-1)?.detail).toBe("Last value 8.4% · reminders every 30m while open")
		}
	})

	it("says what happened to each page an escalation sent", () => {
		{
			const entries = build(
				makeIncident(),
				[],
				[
					makeActivity({
						type: "paged",
						actor: null,
						source: null,
						created_at: "2026-10-15T14:21:00.000Z",
						page: {
							user_id: "user_ben",
							name: "Ben Brook",
							channel: "email",
							status: "sent",
							error_message: null,
						},
					}),
					makeActivity({
						type: "paged",
						actor: null,
						source: null,
						created_at: "2026-10-15T14:22:00.000Z",
						page: {
							user_id: "user_ben",
							name: "Ben Brook",
							channel: "slack",
							status: "failed",
							error_message: "The chat account could not be reached",
						},
					}),
					makeActivity({
						type: "paged",
						actor: null,
						source: null,
						created_at: "2026-10-15T14:23:00.000Z",
						page: {
							user_id: "user_ben",
							name: "Ben Brook",
							channel: "email",
							status: "skipped",
							error_message: "Not sent: the incident was acknowledged",
						},
					}),
				],
			)
			expect.soft(Arr.map(entries.slice(1, 4), (entry) => [entry.title, entry.tone])).toEqual([
				["Paged Ben Brook by email", "info"],
				["Couldn't page Ben Brook by Slack DM", "crit"],
				["Skipped paging Ben Brook by email", "neutral"],
			])
			expect.soft(entries[2]?.detail).toBe("The chat account could not be reached")
		}
		{
			// reads a queued page with an error as a retry
			const entries = build(
				makeIncident(),
				[],
				[
					makeActivity({
						type: "paged",
						actor: null,
						source: null,
						created_at: "2026-10-15T14:21:00.000Z",
						page: {
							user_id: "user_ben",
							name: "Ben Brook",
							channel: "email",
							status: "queued",
							error_message: "The email could not be sent",
						},
					}),
				],
			)
			expect
				.soft([entries[1]?.title, entries[1]?.detail])
				.toEqual(["Paging Ben Brook by email", "Retrying: The email could not be sent"])
		}
		{
			// keeps the state still in effect last when an ack came after it
			const entries = build(
				makeIncident({ holdReason: "no_data", heldSince: "2026-10-15T14:40:00.000Z" }),
				[],
				[makeActivity({ created_at: "2026-10-15T14:45:00.000Z" })],
			)
			expect
				.soft(Arr.map(entries, (entry) => entry.title))
				.toEqual(["Incident opened", "Acknowledged by Dana Kim", "Waiting on data"])
		}
	})
})

describe("paged events", () => {
	const paged = (id: string, at: string, page: Record<string, unknown>) =>
		makeActivity({ id, type: "paged", actor: null, source: null, created_at: at, page })

	it("read who was paged on which channel, in order, with a failure's reason", () => {
		{
			const entries = build(
				makeIncident(),
				[],
				[
					paged("evt_tC4d9V79DCDzgbGKhAnffC", "2026-10-15T14:20:00.000Z", {
						user_id: "user_ben",
						name: "Ben Brook",
						channel: "email",
						status: "failed",
						error_message: "Mailbox full",
					}),
					paged("evt_tC4d9V79DCDzgbGKhAnffD", "2026-10-15T14:15:00.000Z", {
						user_id: "user_ben",
						name: "Ben Brook",
						channel: "slack",
						status: "sent",
						error_message: null,
					}),
					paged("evt_tC4d9V79DCDzgbGKhAnffE", "2026-10-15T14:21:00.000Z", {
						user_id: "user_gone",
						name: null,
						channel: "discord",
						status: "skipped",
						error_message: null,
					}),
				],
			)
			const pages = Arr.filter(entries, (entry) => Str.startsWith("page:")(entry.key))
			expect.soft(Arr.map(pages, (entry) => [entry.title, entry.detail, entry.tone])).toEqual([
				["Paged Ben Brook by Slack DM", null, "info"],
				["Couldn't page Ben Brook by email", "Mailbox full", "crit"],
				["Skipped paging a member by Discord DM", "Acknowledged or resolved first", "neutral"],
			])
		}
		{
			// a paged event without its page reads as a page to a member, inventing no channel or outcome
			const entries = build(
				makeIncident(),
				[],
				[
					makeActivity({
						id: "evt_tC4d9V79DCDzgbGKhAnffF",
						type: "paged",
						actor: null,
						source: null,
						created_at: "2026-10-15T14:20:00.000Z",
					}),
				],
			)
			expect
				.soft(Arr.filter(entries, (entry) => Str.startsWith("page:")(entry.key)))
				.toMatchObject([{ title: "Paged a member", detail: null, tone: "neutral" }])
		}
	})
})

describe("time to acknowledge", () => {
	const opened = "2026-11-10T08:00:00.000Z"
	const incident = (
		firstAcknowledgedAt: string | null,
		acknowledgedAt: string | null = firstAcknowledgedAt,
	) =>
		makeIncident({
			firstTriggeredAt: opened,
			firstAcknowledgedAt,
			acknowledgedAt,
			acknowledgedByName: acknowledgedAt === null ? null : "Dana Kim",
			acknowledgedVia: acknowledgedAt === null ? null : "web",
		})

	it("reads the wait before the first acknowledgement, and nothing when there was none", () => {
		expect.soft(timeToAcknowledge(incident("2026-11-10T08:04:30.000Z"))).toBe("4m")
		expect.soft(timeToAcknowledge(incident("2026-11-10T09:05:00.000Z"))).toBe("1h 5m")
		expect.soft(timeToAcknowledge(incident("2026-11-10T08:00:20.000Z"))).toBe("under 1m")
		expect.soft(timeToAcknowledge(incident(null))).toBeNull()

		// says how long the acknowledgement took, and when a later one was not the first
		expect
			.soft(acknowledgedSummary(incident("2026-11-10T08:04:30.000Z")))
			.toBe("Acknowledged by Dana Kim, 4m after it opened")
		// Acknowledged, taken back, then acknowledged again half an hour in.
		expect
			.soft(acknowledgedSummary(incident("2026-11-10T08:04:30.000Z", "2026-11-10T08:30:00.000Z")))
			.toBe("Acknowledged by Dana Kim · first acknowledged after 4m")
		// Unacknowledged now: nobody holds it, whatever the first wait was.
		expect.soft(acknowledgedSummary(incident("2026-11-10T08:04:30.000Z", null))).toBeNull()
	})
})
