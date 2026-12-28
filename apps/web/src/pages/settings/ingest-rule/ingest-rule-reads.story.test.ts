// The Foldkit editor's scene tests on the native page: a saved rule's impact, the 24 hour count
// and a draft opened from a suggestion. The Foldkit page matched late answers by sequence numbers;
// here each window and draft is its own read, so a late answer for another one cannot land.
import { Component, Query } from "effect/ui"
import { IngestRuleValidationError } from "@maple/domain/http"
import { V2IngestRule, V2IngestRulePreview, V2IngestRuleStats } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ReadIngestRule } from "../../../queries/settings-ingest-rule"
import { IngestRulesTag } from "../../../queries/settings-ingestion"
import { RetryImpact, RetryRule } from "./commands"
import { IngestRuleMessage as Msg, startingDraft } from "./model"
import { button, combobox, edit, given, queryArgs, run, story, text, textbox } from "./scene"

const savedRule = Schema.decodeSync(V2IngestRule)({
	id: "irule_YofPTrK9782DWwcnXhpcCw",
	object: "ingest_rule",
	name: "Drop debug logs",
	enabled: true,
	position: 0,
	signals: ["logs", "traces"],
	conditions: [{ field: "service_name", op: "eq", value: "checkout" }],
	action: { type: "drop", keep_percent: 0 },
	created_at: "2026-10-28T12:00:00.000Z",
	updated_at: "2026-10-28T12:00:00.000Z",
})
const editing = { ruleId: savedRule.id, rule: savedRule }

const impactOf = (logs: number, traces: number) => {
	const cell = (dropped: number) => ({
		matched: dropped,
		dropped,
		dropped_bytes: dropped * 1000,
		redacted_values: 0,
		parse_failed: 0,
	})
	const total = cell(logs + traces)
	return Schema.decodeSync(V2IngestRuleStats)({
		object: "ingest_rule_stats",
		start_time: "2026-10-27T12:00:00.000Z",
		end_time: "2026-10-28T12:00:00.000Z",
		rules:
			logs + traces === 0
				? []
				: [
						{
							id: savedRule.id,
							...total,
							signals: [
								{ signal: "logs", ...cell(logs) },
								{ signal: "traces", ...cell(traces) },
							],
						},
					],
		signals: [],
		hourly: [],
	})
}

it("a save makes the next open of the rule read it again", () => {
	expect(
		Query.invalidatesEntry({ invalidates: [IngestRulesTag] }, ReadIngestRule, { id: savedRule.id }),
	).toBe(true)
})

it("ingest rule impact", async () => {
	// a saved rule loads its last 24 hours of counts
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* story(editing)
				expect(queryArgs(s, "impact")).toMatchObject({ window: "24h" })
			}),
		),
	).resolves.toBeUndefined()

	// the impact panel shows what the rule dropped, the bytes dropped and a row per signal
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ ...editing, impact: impactOf(1_200_000, 3000) })
				v.expect(text("Dropped, last 24 hours")).toExist()
				v.expect(text("1.2M")).toExist()
				v.expect(text("1.2 GB")).toExist()
				v.expect(text("3K dropped")).toExist()
				v.expect(text("3.0 MB")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a rule that changed from drop to redact still shows the drops in the window
	const redacting = Schema.decodeSync(V2IngestRule)({
		...Schema.encodeSync(V2IngestRule)(savedRule),
		action: {
			type: "redact",
			keys: ["user.email"],
			detectors: [],
			patterns: [],
			scopes: ["attributes"],
			method: "mask",
		},
	})
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({
					ruleId: savedRule.id,
					rule: redacting,
					impact: impactOf(2000, 0),
				})
				v.expect(text("Dropped, last 24 hours")).toExist()
				v.expect(text("2K")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// each signal row and the list line name what was done to it, both effects when mixed
	const stats = Schema.decodeSync(V2IngestRuleStats)({
		object: "ingest_rule_stats",
		start_time: "2026-10-27T12:00:00.000Z",
		end_time: "2026-10-28T12:00:00.000Z",
		rules: [
			{
				id: savedRule.id,
				matched: 160,
				dropped: 10,
				dropped_bytes: 1000,
				redacted_values: 50,
				parse_failed: 0,
				signals: [
					{
						signal: "logs",
						matched: 10,
						dropped: 10,
						dropped_bytes: 1000,
						redacted_values: 0,
						parse_failed: 0,
					},
					{
						signal: "traces",
						matched: 150,
						dropped: 0,
						dropped_bytes: 0,
						redacted_values: 50,
						parse_failed: 0,
					},
				],
			},
		],
		signals: [],
		hourly: [],
	})
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ ...editing, impact: stats })
				v.expect(text("10 dropped")).toExist()
				v.expect(text("1.0 KB")).toExist()
				v.expect(text("50 values redacted")).toExist()
				v.expect(text("Values redacted")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a rule with no hits says so
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ ...editing, impact: impactOf(0, 0) })
				v.expect(text("No records matched in the last 24 hours.")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// switching to 7 days reads the week, not the day's answer
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* story({ ...editing, impact: impactOf(5, 0) })
				s.send(Msg.PickedImpactWindow({ window: "7d" }))
				expect(queryArgs(s, "impact")).toMatchObject({ window: "7d" })
				s.keepPending("impact")
				const v = yield* given({ ...editing, model: s.model })
				v.expect(text("No records matched in the last 24 hours.")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// 24h, then 7d, then 24h again reads the day again
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* story(editing)
				s.send(Msg.PickedImpactWindow({ window: "7d" }))
				s.keepPending("impact")
				s.send(Msg.PickedImpactWindow({ window: "24h" }))
				expect(queryArgs(s, "impact")).toMatchObject({ window: "24h" })
				s.keepPending("impact")
			}),
		),
	).resolves.toBeUndefined()

	// a failed load offers a retry that asks again for the same window
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ ...editing, impact: { failed: toLoadFailure("boom") } })
				v.expect(text("Couldn't load this rule's counts")).toExist()
				v.click(button("Try again"))
				v.expectExact(RetryImpact)
				v.resolve(RetryImpact, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("a rule that failed to load can be asked for again", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ ruleId: savedRule.id, rule: { failed: toLoadFailure("boom") } })
				v.expect(text("Couldn't load the rule")).toExist()
				v.click(button("Try again"))
				v.expectExact(RetryRule)
				v.resolve(RetryRule, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

describe("ingest rule 24 hour estimate", () => {
	const fresh = { search: { template: "drop-debug-logs" } }
	const estimate = (dropped: number) =>
		Schema.decodeSync(V2IngestRulePreview)({
			object: "ingest_rule_preview",
			start_time: "2026-11-22T12:00:00.000Z",
			end_time: "2026-11-23T12:00:00.000Z",
			signals: [
				{
					signal: "logs",
					scanned_minutes: 1440,
					stored: 8_000_000,
					matched: 1_200_000,
					estimated_dropped: dropped,
					estimated_dropped_bytes: 340_000_000,
					services: [
						{ service_name: "checkout", stored: 5_000_000, matched: 900_000 },
						{ service_name: "api", stored: 3_000_000, matched: 300_000 },
					],
				},
			],
		})

	it("a template counts the last 24 hours", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh)
					expect(queryArgs(s, "estimate")).toMatchObject({
						payload: { action: { type: "drop", keep_percent: 0 } },
					})
				}),
			),
		).resolves.toBeUndefined()

		// typing a value and back again asks for the same count
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh)
					const counted = queryArgs(s, "estimate")
					edit(s, Msg.ChangedText({ part: "keepPercent", value: "5" }))
					expect(queryArgs(s, "estimate")).not.toEqual(counted)
					edit(s, Msg.ChangedText({ part: "keepPercent", value: "0" }))
					expect(queryArgs(s, "estimate")).toEqual(counted)
				}),
			),
		).resolves.toBeUndefined()

		// a draft without a name is still counted
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh)
					const counted = queryArgs(s, "estimate")
					edit(s, Msg.ChangedText({ part: "name", value: "" }))
					expect(queryArgs(s, "estimate")).toEqual(counted)
				}),
			),
		).resolves.toBeUndefined()

		// the estimate says how much the rule would drop, the bytes and the busiest services
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({ ...fresh, estimate: estimate(1_200_000) })
					v.expect(text("Would drop 1.2M of 8M logs (15%)")).toExist()
					v.expect(text("About 340 MB kept off the bill")).toExist()
					v.expect(text("checkout 900K · api 300K")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// an edit asks again for the new draft
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...fresh, estimate: estimate(1) })
					const counted = queryArgs(s, "estimate")
					edit(s, Msg.PickedAction({ actionType: "redact" }))
					expect(queryArgs(s, "estimate")).not.toEqual(counted)
					const v = yield* given({ ...fresh, model: s.model })
					v.expect(text("Would drop", false)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a rule the preview cannot run says so, without offering a retry
		const refused = toLoadFailure(
			new IngestRuleValidationError({
				message: "A pattern in this rule cannot be previewed; the gateway still applies it.",
				problems: ["a regex uses syntax the preview's engine cannot run"],
			}),
		)
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({ ...fresh, estimate: { failed: refused } })
					v.expect(
						text("A pattern in this rule cannot be previewed; the gateway still applies it."),
					).toExist()
					v.expect(text("Couldn't count the last 24 hours.")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a draft that cannot be saved asks for nothing
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					expect(queryArgs(s, "estimate")).toBeUndefined()
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("ingest rule from a suggestion", async () => {
	// a suggestion link opens a draft for that service and level, ready to save
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ search: { service: "checkout", level: "info", keep: 10 } })
				v.expect(textbox("Name")).toHaveValue("Sample info and debug logs from checkout")
				v.expect(combobox("Condition 2 operator")).toHaveText("is below")
				v.expect(text("Ready to save")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a span suggestion matches the exact span name in traces
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given({ search: { service: "api", span: "GET /healthz", keep: 0 } })
				v.expect(textbox("Name")).toHaveValue("Drop GET /healthz in api")
				v.expect(combobox("Condition 1 field")).toHaveText("service")
				v.expect(textbox("Condition 1 value")).toHaveValue("api")
				v.expect(combobox("Condition 2 field")).toHaveText("name")
				v.expect(textbox("Condition 2 value")).toHaveValue("GET /healthz")
				const s = yield* story({ search: { service: "api", span: "GET /healthz", keep: 0 } })
				expect(queryArgs(s, "samples")).toMatchObject({ signal: "traces" })
			}),
		),
	).resolves.toBeUndefined()

	// a long span name still makes a name the rule accepts
	const search = { service: "api", span: `GET /${Str.repeat(20)("segment/")}end`, keep: 0 }
	expect(startingDraft({ ruleId: null, search }).name.length).toBeLessThanOrEqual(120)
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* story({ search })
				expect(queryArgs(s, "estimate")).not.toBeUndefined()
			}),
		),
	).resolves.toBeUndefined()
})
