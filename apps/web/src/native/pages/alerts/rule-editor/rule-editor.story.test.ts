// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rule editor's steps and requests (Story), as the Foldkit editor's update tests held them.
import { Component } from "@effect/ui"
import { AlertDestinationId } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2ChatConnector } from "@maple/domain/http/v2"
import { Effect, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	defaultAnomalyRuleRow,
	scopedAnomalyRuleRow,
} from "../../../../page/alerts/shared/anomaly-test-fixtures"
import { chainDestinations, populatedChains } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { DESTINATION_ID, destinationRow, ruleId, ruleRow } from "../../../../page/kit/alert-test-rows"
import { Navigate, ShowToast } from "../../../app-requests"
import { sentenceCardHeadingId } from "../../../kit/SentenceCard"
import { fixtureInputs } from "./fixtures"
import {
	FocusById,
	RefreshEditorChains,
	RuleEditorMessage as Msg,
	RunRuleTest,
	SaveRule,
	TrackRuleCreated,
} from "./messages"
import { edited, EDITING, run, story, type StoryS, TEMPLATED } from "./scene"
import { followRows } from "./state"
import type { EditorAnswers } from "./states"
import { ENTRY_MODEL } from "./model"
import { DRAFT_ID } from "./fixture-wire"

const DESTINATION = Schema.decodeSync(AlertDestinationId)(DESTINATION_ID)
const ANOMALY: EditorAnswers = { ...TEMPLATED, search: { template: "anomaly" } }

/** An edit; a preview it newly asks for stays pending. */
const send = (s: StoryS, message: Msg) => edited(s, () => s.send(message))
const pickExisting = (s: StoryS, tier: "warning" | "critical") =>
	send(s, Msg.PickedDestinationEntry({ tier, value: `existing:${DESTINATION_ID}` }))
const focusedOn = (s: StoryS, id: string) => {
	s.expectExact(FocusById)
	expect(s.pending[0]?.command.args).toEqual({ id })
	s.resolve(FocusById, Component.noop)
}
/** The save answered: the rule is created (or updated) and the page goes back to the rules. */
const saved = (s: StoryS) => {
	s.resolve(SaveRule, Msg.CompletedSave({ result: Result.succeed(undefined) }))
	if (s.model.editingRuleId === null) s.resolve(TrackRuleCreated, Component.noop)
	s.resolve(Navigate, Component.noop)
}

const toastOf = (s: StoryS) => {
	s.expectExact(ShowToast)
	const args = s.pending[0]?.command.args
	s.resolve(ShowToast, Component.noop)
	return args
}

describe("alert rule editor steps", () => {
	it("editing waits for the rules, then opens on the saved rule without a default destination", () => {
		const entered = { ...ENTRY_MODEL, draftId: DRAFT_ID }
		const waiting = followRows(entered, fixtureInputs({ search: { ruleId: ruleId(2) } }))
		expect(waiting.form).toBeNull()
		const ready = followRows(
			entered,
			fixtureInputs({
				search: { ruleId: ruleId(2) },
				rules: [ruleRow(2, { name: "Payment p95 latency", destination_ids_json: [] })],
				destinations: [destinationRow()],
			}),
		)
		expect(ready.form?.name).toBe("Payment p95 latency")
		expect(ready.savedForm).toEqual(ready.form)
		expect(ready.form?.destinationIds).toEqual([])
		expect(ready.editingRuleId).toBe(ruleId(2))
	})

	it("a new rule starts on the destination the org's rules use", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					expect(s.model.form?.destinationIds).toEqual([DESTINATION_ID])
					expect(s.model.form?.name).toBe("Slow P95 latency")
				}),
			),
		).resolves.toBeUndefined())

	it("a rule a newer build rewrites while it is open stops the editor instead of saving over it", () => {
		const open = followRows(
			{ ...ENTRY_MODEL, draftId: DRAFT_ID },
			fixtureInputs({ ...EDITING, rules: [ruleRow(2)] }),
		)
		expect(open.form).not.toBeNull()
		const rewritten = followRows(
			open,
			fixtureInputs({ ...EDITING, rules: [ruleRow(2, { signal_type: "a_future_signal" })] }),
		)
		expect(rewritten.form).toBeNull()
		expect(rewritten.status).toBe("Unreadable")
	})

	it("a widget link without its snapshot prefills from the dashboard, or says it could not load", () => {
		const search = { dashboardId: "dash-1", widgetId: "w-1" }
		const entered = { ...ENTRY_MODEL, draftId: DRAFT_ID }
		expect(followRows(entered, fixtureInputs({ search })).form).toBeNull()
		const failed = followRows(entered, fixtureInputs({ search, dashboards: "failed" }))
		expect(failed.notices).toEqual([
			{ severity: "warning", message: "Couldn't load dashboards. Starting from a blank alert." },
		])
	})

	it("switching SQL to Built-in says what it dropped; a template lands in the query builder", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					send(s, Msg.ClickedSignalKind({ kind: "raw_query" }))
					send(s, Msg.ClickedSignalKind({ kind: "builtin" }))
					expect(s.model.kindNotice).toContain("SQL doesn't carry over")
					send(s, Msg.ClickedShowTemplates())
					send(s, Msg.ClickedTemplate({ id: "slow_p99" }))
					expect(s.model.form?.signalType).toBe("builder_query")
					expect(s.model.isTemplatesOpen).toBe(false)
				}),
			),
		).resolves.toBeUndefined())

	it("a tag commits on Enter, canonical and once; Backspace on an empty draft removes the last", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					s.send(Msg.ChangedTagDraft({ value: " Payments " }))
					s.send(Msg.PressedTagKey({ key: "Enter" }))
					s.send(Msg.ChangedTagDraft({ value: "payments" }))
					s.send(Msg.PressedTagKey({ key: "Enter" }))
					expect(s.model.form?.tags).toEqual(["payments"])
					expect(s.model.tagDraft).toBe("")
					s.send(Msg.PressedTagKey({ key: "Backspace" }))
					expect(s.model.form?.tags).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("a thing to fix in the action bar opens its card and focuses its field", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(EDITING)
					send(s, Msg.ChangedField({ field: "threshold", value: "" }))
					expect(s.model.expandedCards).toContain("condition")
					s.send(Msg.ClickedCollapseCard({ card: "condition" }))
					focusedOn(s, "sentence-card-condition-summary")
					s.send(Msg.ClickedIssue({ issue: "Threshold" }))
					focusedOn(s, "rule-threshold")
					expect(s.model.touchedFields).toContain("rule-threshold")
				}),
			),
		).resolves.toBeUndefined())

	it("a saved rule opens on its summaries; a card opens, and Done closes it back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(EDITING)
					expect(s.model.expandedCards).toEqual([])
					s.send(Msg.ClickedExpandCard({ card: "notify" }))
					focusedOn(s, sentenceCardHeadingId("notify"))
					expect(s.model.expandedCards).toEqual(["notify"])
					s.send(Msg.ClickedCollapseCard({ card: "notify" }))
					focusedOn(s, "sentence-card-notify-summary")
					expect(s.model.expandedCards).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("breaches count in a row, or out of the last N once that is picked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					send(s, Msg.PickedSelect({ id: "rule-breach-mode", value: "window" }))
					expect(s.model.isBreachWindowOpen).toBe(true)
					send(s, Msg.ChangedField({ field: "breachesOutOf", value: "5" }))
					expect(s.model.form?.breachesOutOf).toBe("5")
					send(s, Msg.PickedSelect({ id: "rule-breach-mode", value: "row" }))
					expect(s.model.form?.breachesOutOf).toBe("")
				}),
			),
		).resolves.toBeUndefined())

	it("a dry run evaluates once; an answer for another form is dropped with no toast", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					s.send(Msg.ClickedDryRun())
					s.expectExact(RunRuleTest)
					const key = s.model.test?.key ?? ""
					s.resolve(
						RunRuleTest,
						Msg.CompletedTest({
							isSending: false,
							key: "another form",
							result: Result.succeed({ key: "another form", status: "healthy", value: 1 }),
						}),
					)
					expect(s.model.test?.key).toBe(key)
					s.send(
						Msg.CompletedTest({
							isSending: false,
							key,
							result: Result.succeed({ key, status: "breached", value: 2 }),
						}),
					)
					expect(toastOf(s)).toMatchObject({ type: "success", title: "Preview updated" })
					expect(s.model.dryRun?.status).toBe("breached")
				}),
			),
		).resolves.toBeUndefined())

	it("a failed Send test says the notification failed, not the preview", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					s.send(Msg.ClickedSendTest())
					const key = s.model.test?.key ?? ""
					s.resolve(
						RunRuleTest,
						Msg.CompletedTest({
							isSending: true,
							key,
							result: Result.fail({ title: "Bad", message: "Slack said no" }),
						}),
					)
					expect(toastOf(s)).toMatchObject({
						type: "error",
						title: "Couldn't send test notification",
					})
				}),
			),
		).resolves.toBeUndefined())

	it("Connect in the add destination menu links Slack in a popup, then opens its destination form", () =>
		expect(
			run(
				Effect.gen(function* () {
					const connector = (workspaces: ReadonlyArray<unknown>) =>
						Schema.decodeUnknownSync(V2ChatConnector)({
							id: "slack",
							object: "chat_connector",
							name: "Slack",
							available: true,
							workspaces,
							supports_identity: true,
						})
					const s = yield* story({ ...TEMPLATED, connectors: [connector([])] })
					s.send(Msg.PickedDestinationEntry({ tier: "critical", value: "connect:slack" }))
					expect(s.model.chatConnect.active?.connector).toBe("slack")
					const workspace = {
						id: encodePublicId(
							PublicIdPrefixes.chatWorkspace,
							"0199a0d5-0000-7000-8000-000000000003",
						),
						object: "chat_workspace",
						connector: "slack",
						external_workspace_id: "T03",
						name: "Acme Ops",
						settings: {},
						alerts_enabled: true,
						direct_messages_enabled: true,
						assistant_enabled: true,
						created_at: "2026-09-01T00:00:00.000Z",
					}
					s.send(Msg.AnsweredConnectors({ connectors: [connector([workspace])] }))
					expect(s.model.chatConnect.active).toBeNull()
					expect(s.model.destinationDialog?.form.type).toBe("chat")
					expect(s.model.destinationTier).toBe("critical")
				}),
			),
		).resolves.toBeUndefined())

	it("a destination created from the Critical tier joins the Critical tier", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ANOMALY)
					send(s, Msg.PickedDestinationEntry({ tier: "critical", value: "type:webhook" }))
					expect(s.model.destinationDialog?.form.type).toBe("webhook")
					send(s, Msg.CreatedDestination({ id: DESTINATION }))
					expect(toastOf(s)).toMatchObject({ type: "success", title: "Destination created" })
					expect(s.model.destinationDialog).toBeNull()
					expect(s.model.form?.escalation?.destinationIds).toEqual([DESTINATION_ID])
					expect(s.model.form?.destinationIds).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("picking signals narrows an anomaly rule, and saving sends the scope with both pinned tiers", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ANOMALY)
					// Anomaly paging is opt-in: a new anomaly rule pages nobody until picked.
					expect(s.model.form?.destinationIds).toEqual([])
					send(s, Msg.ChangedField({ field: "name", value: "Checkout anomalies" }))
					send(s, Msg.ToggledAnomalySignal({ signal: "error_spike" }))
					send(s, Msg.ToggledAnomalySignal({ signal: "error_rate" }))
					pickExisting(s, "critical")
					expect(s.model.form?.anomalySignals).toEqual(["error_rate", "error_spike"])
					s.send(Msg.ClickedSave())
					s.expectExact(SaveRule)
					expect(s.pending[0]?.command.args).toMatchObject({
						payload: {
							signal_type: "anomaly",
							anomaly_signals: ["error_rate", "error_spike"],
							thresholds: [
								expect.objectContaining({ severity: "warning", value: 1 }),
								expect.objectContaining({ severity: "critical", value: 2 }),
							],
						},
					})
					saved(s)
				}),
			),
		).resolves.toBeUndefined())

	it("a scoped anomaly rule with nobody to page cannot be saved", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ANOMALY)
					send(s, Msg.ChangedField({ field: "name", value: "Error rate anomalies" }))
					send(s, Msg.ToggledAnomalySignal({ signal: "error_rate" }))
					pickExisting(s, "warning")
					send(s, Msg.ClickedRemoveDestination({ tier: "warning", id: DESTINATION }))
					s.send(Msg.ClickedSave())
					s.expectExact(FocusById)
					s.resolve(FocusById, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the default anomaly rule keeps its kind and scope, and saves unrouted", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						...EDITING,
						search: { ruleId: ruleId(7) },
						rules: [defaultAnomalyRuleRow()],
					})
					const before = s.model.form
					send(s, Msg.ToggledAnomalySignal({ signal: "throughput" }))
					send(s, Msg.ClickedSignalKind({ kind: "builtin" }))
					send(s, Msg.ChangedChips({ id: "rule-services", selected: ["checkout"] }))
					expect(s.model.form).toEqual(before)
					send(s, Msg.ChangedField({ field: "name", value: "Anomalies (everything else)" }))
					s.send(Msg.ClickedSave())
					s.expectExact(SaveRule)
					saved(s)
				}),
			),
		).resolves.toBeUndefined())

	it("editing a scoped anomaly rule opens on its scope", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						...EDITING,
						search: { ruleId: ruleId(8) },
						rules: [scopedAnomalyRuleRow()],
					})
					expect(s.model.form?.signalType).toBe("anomaly")
					expect(s.model.form?.serviceNames).toEqual(["checkout"])
					expect(s.model.form?.anomalySignals).toEqual(["error_rate", "latency_p95"])
				}),
			),
		).resolves.toBeUndefined())

	it("switching to Anomaly drops the destination the editor pre-selected, not one the user picked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const auto = yield* story(TEMPLATED)
					expect(auto.model.autoDestinationId).toBe(DESTINATION_ID)
					send(auto, Msg.ClickedSignalKind({ kind: "anomaly" }))
					expect(auto.model.form?.destinationIds).toEqual([])
					const picked = yield* story(TEMPLATED)
					send(picked, Msg.ClickedRemoveDestination({ tier: "warning", id: DESTINATION }))
					pickExisting(picked, "warning")
					send(picked, Msg.ClickedSignalKind({ kind: "anomaly" }))
					expect(picked.model.form?.destinationIds).toEqual([DESTINATION_ID])
				}),
			),
		).resolves.toBeUndefined())

	it("a chain alone routes a tier; a tier with neither cannot be saved, and the picker shows why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const chains = populatedChains([])
					const chain = chains[0]?.id ?? ""
					const s = yield* story({ ...TEMPLATED, destinations: chainDestinations, chains })
					send(s, Msg.ClickedRemoveDestination({ tier: "warning", id: DESTINATION }))
					expect(s.model.touchedFields).toContain("rule-chain-warning-trigger")
					s.send(Msg.ClickedSave())
					s.expectExact(FocusById)
					s.resolve(FocusById, Component.noop)
					send(s, Msg.PickedSelect({ id: "rule-chain-warning", value: chain }))
					expect(s.model.form?.escalationChainId).toBe(chain)
					s.send(Msg.ClickedSave())
					s.expectExact(SaveRule)
					saved(s)
				}),
			),
		).resolves.toBeUndefined())

	it("returning to the tab reads the chains again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					s.send(Msg.ReturnedToTab())
					s.expectExact(RefreshEditorChains)
					s.resolve(RefreshEditorChains, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a metric search is kept for the picker's next read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					s.send(Msg.ChangedMetricSearch({ search: "http" }))
					expect(s.model.metricSearch).toBe("http")
				}),
			),
		).resolves.toBeUndefined())
})
