// The rule editor's steps and requests (Story), as the Foldkit editor's update tests held them.
import { Component } from "effect/ui"
import { AlertDestinationId } from "@maple/domain/http"

import { Effect, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { defaultAnomalyRuleRow, scopedAnomalyRuleRow } from "../model/shared/anomaly-test-fixtures"
import { chainDestinations, populatedChains } from "../model/shared/escalation-test-fixtures"
import { DESTINATION_ID, ruleId } from "../../../kit/alert-test-rows"
import { LeavePage, Navigate, ShowToast } from "../../../app-requests"

import { FocusById, RuleEditorMessage as Msg, RunRuleTest, SaveRule, TrackRuleCreated } from "./messages"
import { isHoldingEdits } from "./state"
import { edited, EDITING, run, story, type StoryS, TEMPLATED } from "./scene"

import type { EditorAnswers } from "./states"

const DESTINATION = Schema.decodeSync(AlertDestinationId)(DESTINATION_ID)
const ANOMALY: EditorAnswers = { ...TEMPLATED, search: { template: "anomaly" } }

/** An edit; a preview it newly asks for stays pending. */
const send = (s: StoryS, message: Msg) => edited(s, () => s.send(message))
const pickExisting = (s: StoryS, tier: "warning" | "critical") =>
	send(s, Msg.PickedDestinationEntry({ tier, value: `existing:${DESTINATION_ID}` }))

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
	it("a new rule starts on the destination the org's rules use", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					expect(s.model.form?.destinationIds).toEqual([DESTINATION_ID])
					expect(s.model.form?.name).toBe("Slow P95 latency")
				}),
			),
		).resolves.toBeUndefined()

		// a template opened by its link fills the query builder, as picking it in the editor does
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						...TEMPLATED,
						search: { template: "high_error_rate", serviceName: "checkout" },
					})
					expect(s.model.form).toMatchObject({
						signalType: "builder_query",
						queryBuilderDraft: {
							aggregation: "error_rate",
							whereClause: 'root_only = true AND service.name = "checkout"',
						},
					})
				}),
			),
		).resolves.toBeUndefined()

		// a traffic floor fires on silence only as a Built-in rule, from the link and picked in the editor
		await expect(
			run(
				Effect.gen(function* () {
					const linked = yield* story({ ...TEMPLATED, search: { template: "throughput_drop" } })
					expect(linked.model.form?.signalType).toBe("throughput")
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...TEMPLATED, search: {} })
					send(s, Msg.ClickedTemplate({ id: "throughput_drop" }))
					expect(s.model.form?.signalType).toBe("throughput")
				}),
			),
		).resolves.toBeUndefined()

		// Apdex has no query, so its template stays Built-in
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...TEMPLATED, search: { template: "low_apdex" } })
					expect(s.model.form?.signalType).toBe("apdex")
				}),
			),
		).resolves.toBeUndefined()

		// a service no filter can name keeps the rule Built-in, from the link and picked in the editor
		const serviceName = `api "blue" 'east'`
		const scoped = { signalType: "error_rate", serviceNames: [serviceName] }
		await expect(
			run(
				Effect.gen(function* () {
					const linked = yield* story({
						...TEMPLATED,
						search: { template: "high_error_rate", serviceName },
					})
					expect(linked.model.form).toMatchObject(scoped)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...TEMPLATED, search: { serviceName } })
					send(s, Msg.ClickedTemplate({ id: "high_error_rate" }))
					expect(s.model.form).toMatchObject(scoped)
				}),
			),
		).resolves.toBeUndefined()

		// a trace query filters on one service, so a template picked for two stays Built-in
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...TEMPLATED, search: {} })
					const serviceNames = ["checkout", "api"]
					send(s, Msg.ClickedSignalKind({ kind: "builtin" }))
					send(s, Msg.ChangedChips({ id: "rule-services", selected: serviceNames }))
					send(s, Msg.ClickedTemplate({ id: "high_error_rate" }))
					expect(s.model.form).toMatchObject({ signalType: "error_rate", serviceNames })
				}),
			),
		).resolves.toBeUndefined()

		// an added tag is canonical and listed once; one no longer selected goes
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					s.send(Msg.ChangedTags({ selected: [" Payments "] }))
					s.send(Msg.ChangedTags({ selected: ["payments", "PAYMENTS", "prod"] }))
					expect(s.model.form?.tags).toEqual(["payments", "prod"])
					s.send(Msg.ChangedTags({ selected: ["prod"] }))
					expect(s.model.form?.tags).toEqual(["prod"])
				}),
			),
		).resolves.toBeUndefined()

		// a failed Send test says the notification failed, not the preview
		await expect(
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
		).resolves.toBeUndefined()

		// picking signals narrows an anomaly rule, and saving sends the scope with both pinned tiers
		await expect(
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
		).resolves.toBeUndefined()

		// a scoped anomaly rule with nobody to page cannot be saved
		await expect(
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
		).resolves.toBeUndefined()

		// the default anomaly rule keeps its kind and scope, and saves unrouted
		await expect(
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
		).resolves.toBeUndefined()
	})

	it("editing a scoped anomaly rule opens on its scope", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// a chain alone routes a tier; a tier with neither cannot be saved, and the picker shows why
		await expect(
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
		).resolves.toBeUndefined()
	})

	it("removing a new rule's default destination is an edit, and picking it again is none", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(TEMPLATED)
					expect(s.model.form?.destinationIds).toEqual([DESTINATION])
					send(s, Msg.ClickedRemoveDestination({ tier: "warning", id: DESTINATION }))
					expect(isHoldingEdits(s.model)).toBe(true)
					pickExisting(s, "warning")
					expect(isHoldingEdits(s.model)).toBe(false)
				}),
			),
		).resolves.toBeUndefined())

	it.each([
		["a new rule", TEMPLATED],
		["a saved rule", EDITING],
	] as const)("%s asks before its edits are left behind, and only then", (_, answers) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answers)
					// Untouched, the default destination and all, it lets go.
					expect(isHoldingEdits(s.model)).toBe(false)
					send(s, Msg.ChangedField({ field: "name", value: "Checkout is slow" }))
					expect(isHoldingEdits(s.model)).toBe(true)
					s.send(Msg.BlockedNavigation({ url: "/services" }))
					expect(s.model.isLeaveOpen).toBe(true)
					s.send(Msg.RequestedCloseLeaveDialog())
					expect(s.model.form?.name).toBe("Checkout is slow")
					s.send(Msg.BlockedNavigation({ url: "/services" }))
					s.send(Msg.ClickedDiscard()).expectExact(
						LeavePage.make({ url: "/services", isReplace: false }),
					)
					s.resolve(LeavePage, Component.noop)
					s.send(Msg.ClickedSave()).expectExact(SaveRule)
					saved(s)
					expect(isHoldingEdits(s.model)).toBe(false)
				}),
			),
		).resolves.toBeUndefined(),
	)
})
