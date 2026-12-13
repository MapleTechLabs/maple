// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rule editor driven as a user drives it: its Commands and Queries run for real over a v2 API
// and synced rows held in memory (`./play`).
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { MountDialog } from "@maple/views/kit/Dialog"
import { Array as Arr, Effect } from "effect"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { destinationRow, ruleId } from "../../../kit/alert-test-rows"
import { RuleEditorPageNoDeps } from "./RuleEditorPage"
import {
	answerPreviews,
	apiRequests,
	editorProps,
	islandReports,
	publicDestinationId,
	run,
	storedRules,
	visit,
	wireRule,
} from "./play"

// `FocusById` waits two animation frames, which only a browser paints: here none ever comes.
beforeAll(() => {
	vi.stubGlobal("requestAnimationFrame", () => 0)
	vi.stubGlobal("cancelAnimationFrame", () => undefined)
})
afterAll(() => {
	vi.unstubAllGlobals()
})

const byId = (id: string) => Locator.attr("id", id)

const WARN = "0199a001-0000-7000-8000-000000000001"
const PAGER = "0199a001-0000-7000-8000-000000000002"

// A rule as the API or MCP writes it: two tiers, each with its own destination, 2 of the last 4.
const tiers = [
	{
		severity: "warning",
		value: 0.007,
		upper: null,
		recovery_value: 0.005,
		destination_ids: [publicDestinationId(WARN)],
		escalation_chain_id: null,
	},
	{
		severity: "critical",
		value: 0.03,
		upper: null,
		recovery_value: null,
		destination_ids: [publicDestinationId(PAGER)],
		escalation_chain_id: null,
	},
] as const

const tiered = wireRule(1, {
	name: "Checkout errors",
	thresholds: tiers,
	threshold: 0.007,
	destination_ids: [publicDestinationId(WARN), publicDestinationId(PAGER)],
	breaches_out_of: 4,
})

const webhook = (id: string, url: string) =>
	destinationRow({ id, config_json: { summary: url, channelLabel: null } })

const destinations = [
	webhook(WARN, "https://hooks.acme.test/warn"),
	webhook(PAGER, "https://hooks.acme.test/page"),
]

const RULE_PATH = `/v2/alerts/rules/${tiered.id}`

/** The body a save of the untouched rule sends: every stored field, as stored. */
const savedBody = {
	name: "Checkout errors",
	notes: null,
	notification_template: null,
	enabled: true,
	thresholds: tiers,
	severity: "critical",
	service_names: [],
	exclude_service_names: [],
	environments: [],
	tags: [],
	group_by: null,
	signal_type: "error_rate",
	comparator: "gt",
	threshold: 0.007,
	threshold_upper: null,
	window_minutes: 5,
	evaluation_interval_minutes: null,
	minimum_sample_count: 0,
	consecutive_breaches_required: 2,
	breaches_out_of: 4,
	consecutive_healthy_required: 2,
	renotify_interval_minutes: 30,
	apdex_threshold_ms: null,
	query_builder_draft: null,
	raw_query_sql: null,
	raw_query_reducer: null,
	alert_on_no_data: false,
	destination_ids: [publicDestinationId(WARN), publicDestinationId(PAGER)],
}

// What the page asks the root for once a save lands: the rules list, with a toast.
const leftForRules = {
	_tag: "Request",
	out: {
		_tag: "RequestedNavigation",
		url: "/alerts/rules",
		isReplace: false,
		toast: { type: "success", title: "Rule updated", description: "" },
	},
}

const templatePicker = HtmlLocator.role("dialog", { name: "Start with a template" })
const issueButton = (name: string) => HtmlLocator.role("button", { name })

describe("the rule editor", () => {
	// A rule written by the API or MCP, then edited in the UI: the path that dropped tiers.
	test("keeps an API-made tiered rule intact through UI edits", () =>
		run(
			{ rules: [tiered], destinations },
			Effect.gen(function* () {
				yield* visit(
					Effect.gen(function* () {
						const play = yield* HtmlPlay.make(
							RuleEditorPageNoDeps,
							editorProps({ ruleId: ruleId(1) }),
						)
						// Each tier still notifies its own destination.
						yield* play
							.expect(byId("sentence-card-notify-summary"))
							.toHaveText(
								/hooks\.acme\.test\/warn, critical also https:\/\/hooks\.acme\.test\/page/,
							)
						// A saved rule opens as closed cards: each field sits behind its card's summary.
						yield* play.click(byId("sentence-card-condition-summary"))
						yield* play.expect(byId("rule-threshold")).toHaveValue("0.7")
						yield* play.expect(byId("rule-recovery")).toHaveValue("0.5")
						yield* play.expect(HtmlLocator.label("Critical threshold")).toHaveValue("3")
						yield* play.expect(HtmlLocator.label("Out of the last")).toHaveValue("4")

						yield* play.click(byId("sentence-card-name-summary"))
						yield* play.expect(HtmlLocator.label("Rule name")).toHaveValue("Checkout errors")
						yield* play.type(HtmlLocator.label("Rule name"), "Checkout errors renamed")
						yield* play.click(HtmlLocator.role("button", { name: "Save changes" }))
					}),
				)
				const renamedBody = { ...savedBody, name: "Checkout errors renamed" }
				expect(yield* apiRequests("PATCH")).toEqual([
					{ method: "PATCH", path: RULE_PATH, status: 200, body: renamedBody },
				])
				expect(yield* islandReports).toContainEqual(leftForRules)
				const [renamed] = yield* storedRules
				expect(renamed?.name).toBe("Checkout errors renamed")
				expect(renamed?.thresholds).toEqual(tiers)
				expect(renamed?.breaches_out_of).toBe(4)

				// A second page load reads the saved rule back, then moves only the critical tier.
				yield* visit(
					Effect.gen(function* () {
						const play = yield* HtmlPlay.make(
							RuleEditorPageNoDeps,
							editorProps({ ruleId: ruleId(1) }),
						)
						yield* play.click(byId("sentence-card-name-summary"))
						yield* play
							.expect(HtmlLocator.label("Rule name"))
							.toHaveValue("Checkout errors renamed")
						yield* play.click(byId("sentence-card-condition-summary"))
						yield* play.expect(byId("rule-threshold")).toHaveValue("0.7")
						yield* play.type(HtmlLocator.label("Critical threshold"), "4")
						yield* play.click(HtmlLocator.role("button", { name: "Save changes" }))
					}),
				)
				const [warning, critical] = tiers
				const retunedBody = { ...renamedBody, thresholds: [warning, { ...critical, value: 0.04 }] }
				expect(yield* apiRequests("PATCH")).toEqual([
					{ method: "PATCH", path: RULE_PATH, status: 200, body: renamedBody },
					{ method: "PATCH", path: RULE_PATH, status: 200, body: retunedBody },
				])
				const [retuned] = yield* storedRules
				expect(retuned?.thresholds).toEqual(retunedBody.thresholds)
				expect(retuned?.breaches_out_of).toBe(4)
			}),
		))

	test("names an empty range bound before save", () =>
		run(
			{ destinations: [destinationRow()] },
			Effect.gen(function* () {
				yield* visit(
					Effect.gen(function* () {
						const play = yield* HtmlPlay.make(RuleEditorPageNoDeps, editorProps())
						// The template picker opens first; Cancel closes it on the default rule.
						yield* play.expect(templatePicker).toExist()
						yield* play.click(HtmlLocator.role("button", { name: "Cancel" }))
						// Only a browser plays the exit transition: its mount reports it over.
						yield* play.mounted(MountDialog, { _tag: "Exited" })
						yield* play.expect(templatePicker).toBeAbsent()
						yield* play.type(HtmlLocator.label("Rule name"), "Latency band")
						yield* play.expect(Locator.text("Fix before saving:", { exact: true })).toBeAbsent()

						yield* play.click(HtmlLocator.role("combobox", { name: "Condition" }))
						// A range has no tiers: its note goes, and the select must not remount.
						yield* play.click(HtmlLocator.role("option", { name: "is between" }))
						yield* play
							.expect(HtmlLocator.role("combobox", { name: "Condition" }))
							.toHaveText("is between")

						// The action bar lists what blocks the save, each a link to its field.
						yield* play.expect(Locator.text("Fix before saving:", { exact: true })).toExist()
						yield* play.expect(issueButton("Upper threshold")).toExist()
						yield* play.click(HtmlLocator.role("button", { name: "Create rule" }))
						yield* play.expect(issueButton("Upper threshold")).toExist()

						yield* play.type(HtmlLocator.label("To"), "9")
						yield* play.expect(issueButton("Upper threshold")).toBeAbsent()
						yield* play.expect(Locator.text("Fix before saving:", { exact: true })).toBeAbsent()
					}),
				)
				// The blocked save sent nothing: every request so far is a read or a preview.
				const writes = Arr.filter(yield* apiRequests(), ({ path }) => path === "/v2/alerts/rules")
				expect(writes).toEqual([])
			}),
		))

	test("previews a SQL rule, and says so when its query fails", () =>
		run(
			{ destinations: [destinationRow()] },
			Effect.gen(function* () {
				yield* visit(
					Effect.gen(function* () {
						const play = yield* HtmlPlay.make(RuleEditorPageNoDeps, editorProps())
						yield* play.click(HtmlLocator.role("button", { name: "Cancel" }))
						yield* play.mounted(MountDialog, { _tag: "Exited" })
						yield* play.click(HtmlLocator.role("button", { name: "SQL" }))

						// The default SQL draws: its threshold caption, and the check the API timed.
						yield* play.expect(Locator.text("Breach above")).toHaveText("Breach above 0.05")
						yield* play.expect(Locator.testId("query-time-meter")).toExist()
						yield* play.expect(Locator.text("Preview query failed")).toBeAbsent()

						// A new threshold is a new preview, which the warehouse now refuses.
						yield* answerPreviews({ _tag: "Failed", message: "Unknown column nope" })
						yield* play.type(byId("rule-threshold"), "7")
						yield* play.expect(Locator.text("Preview query failed", { exact: true })).toExist()
						yield* play.expect(Locator.text("Unknown column nope", { exact: true })).toExist()
						yield* play.expect(Locator.text("Breach above")).toBeAbsent()
					}),
				)
				const range = { start_time: "2026-09-25T00:00:00.000Z", end_time: "2026-10-01T12:00:00.000Z" }
				const sql = { signal_type: "raw_query", raw_query_reducer: "identity", comparator: "gt" }
				expect(yield* apiRequests("POST")).toMatchObject([
					{
						status: 200,
						body: { rule: { signal_type: "builder_query", threshold: 0.05 }, ...range },
					},
					{ status: 200, body: { rule: { ...sql, threshold: 0.05 }, ...range } },
					{ status: 400, body: { rule: { ...sql, threshold: 7 }, ...range } },
				])
			}),
		))
})
