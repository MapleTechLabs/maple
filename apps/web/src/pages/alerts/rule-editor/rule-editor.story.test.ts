// The rule editor's steps and requests (Story), as the Foldkit editor's update tests held them.
import { Component } from "effect/ui"
import { AlertDestinationId } from "@maple/domain/http"

import { Effect, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { chainDestinations, populatedChains } from "../model/shared/escalation-test-fixtures"
import { DESTINATION_ID } from "../../../kit/alert-test-rows"
import { LeavePage, Navigate, ShowToast } from "../../../app-requests"

import { FocusById, RuleEditorMessage as Msg, RunRuleTest, SaveRule, TrackRuleCreated } from "./messages"
import { isHoldingEdits } from "./state"
import { edited, EDITING, run, story, type StoryS, TEMPLATED } from "./scene"

const DESTINATION = Schema.decodeSync(AlertDestinationId)(DESTINATION_ID)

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
	})

	it("a chain alone routes a tier", async () => {
		// a tier with neither a destination nor a chain cannot be saved, and the picker shows why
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
