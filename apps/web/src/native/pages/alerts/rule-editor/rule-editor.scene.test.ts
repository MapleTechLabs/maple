// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rule editor's behaviour, as the Foldkit editor's scene and update tests held it.
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { Effect, Result } from "effect"
import { describe, expect, it } from "vitest"
import { INTERVAL_SELECT_ID } from "../../../../page/alerts/editor/interval"
import { NOW, ORG, ruleRow } from "../../../../page/kit/alert-test-rows"
import { Navigate, ShowToast } from "../../../app-requests"
import { sentenceCardHeadingId } from "../../../kit/SentenceCard"
import { DRAFT_ID, timedPreview } from "./fixture-wire"
import { ruleEditorFixtureProps } from "./fixtures"
import {
	FocusById,
	GenerateDraftId,
	ReadClock,
	ReloadPage,
	RuleEditorMessage as Msg,
	SaveRule,
	TrackRuleCreated,
} from "./messages"
import { RuleEditorPageNoDeps } from "./RuleEditorPage"
import { button, EDITING, edited, focused, given, keep, run, TEMPLATED, text } from "./scene"
import { breadcrumbsOf } from "./view"

const hint = (every: string) => text(`Each check looks at this much data, checked every ${every}.`)
const interval = HtmlLocator.role("combobox", { name: "Check every" })
const field = (name: string) => HtmlLocator.label(name)

describe("alert rule editor", () => {
	it("a new rule opens on the template picker, in the query builder, once its draft id is read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(RuleEditorPageNoDeps, ruleEditorFixtureProps(ORG, {}))
					s.expectExact(GenerateDraftId, ReadClock)
					keep(s, [])
					s.resolve(ReadClock, Msg.ReadClock({ nowMs: NOW }))
					s.keepPending("lookups")
					s.resolve(GenerateDraftId, Msg.GeneratedDraftId({ id: DRAFT_ID }))
					s.keepPending("preview")
					expect(s.model.form?.signalType).toBe("builder_query")
					expect(s.model.form?.queryBuilderDraft.id).toBe(DRAFT_ID)
					expect(s.model.isTemplatesOpen).toBe(true)
					expect(s.model.expandedCards).toEqual(["watch", "condition", "notify", "name"])
				}),
			),
		).resolves.toBeUndefined())

	it("a templated rule saves once when ready, lands on the rules with a toast, and records the create", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					s.expect(text("Ready to save")).toExist()
					s.click(button("Create rule"))
					s.expectExact(SaveRule)
					// Saving: the button spins and a second press sends nothing.
					s.expect(button("Create rule")).toHaveAttribute("data-loading")
					s.resolve(SaveRule, Msg.CompletedSave({ result: Result.succeed(undefined) }))
					s.expectExact(TrackRuleCreated, Navigate)
					expect(s.pending[1]?.command.args).toMatchObject({
						url: "/alerts/rules",
						toast: { type: "success", title: "Rule created" },
					})
					s.resolve(TrackRuleCreated, Component.noop).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the crumbs go through Rules: a new rule, or an edit", () => {
		expect(breadcrumbsOf(false)).toEqual([
			{ label: "Alerts", href: "/alerts" },
			{ label: "Rules", href: "/alerts/rules" },
			{ label: "New rule" },
		])
		expect(breadcrumbsOf(true).at(-1)).toEqual({ label: "Edit rule" })
	})

	it("a failed save says so and records nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					s.click(button("Create rule"))
					s.resolve(
						SaveRule,
						Msg.CompletedSave({ result: Result.fail({ title: "Bad", message: "nope" }) }),
					)
					s.expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't save rule",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an incomplete rule cannot be saved: the press lands on what to fix and sends nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					s.type(field("Rule name"), "")
					s.click(button("Create rule"))
					focused(s, "rule-name")
					s.expect(text("Give the rule a name.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the severity radios each keep their own hidden input, so the field label names neither", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					s.expect(HtmlLocator.role("radio", { name: "Warning" })).toHaveCount(1)
					s.expect(Locator.attr("id", "rule-severity-input")).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("the window hint says how often the window is checked, beside the saved value while editing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					edited(s, () => s.type(field("Window"), "5"))
					s.expect(hint("minute")).toExist()
					edited(s, () => s.type(field("Window"), "15"))
					s.expect(hint("3 min")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(EDITING)
					s.click(button(/^Alert when: /))
					focused(s, sentenceCardHeadingId("condition"))
					edited(s, () => s.type(field("Window"), "60"))
					s.expect(text("Window was ")).toExist()
					s.expect(hint("5 min")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the check interval picker sets how often the rule runs, and refuses one longer than the window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					edited(s, () => s.type(field("Window"), "15"))
					s.expect(interval).toHaveText(/Auto · 3 min/)
					s.childEmit(
						Select,
						`alert-rule-select-${INTERVAL_SELECT_ID}`,
						SelectEvents.ChangedValue({ value: "10" }),
					)
					s.expect(hint("10 min")).toExist()
					s.expect(interval).toHaveText(/10 min/)
					s.childEmit(
						Select,
						`alert-rule-select-${INTERVAL_SELECT_ID}`,
						SelectEvents.ChangedValue({ value: "30" }),
					)
					s.expect(interval).toHaveText(/30 min/)
					s.expect(
						text("Longer than the window, so data between checks would go unread."),
					).toExist()
					// Blocked: the press lands on the interval, and nothing is sent.
					s.click(button("Create rule"))
					s.expectExact(FocusById)
					s.resolve(FocusById, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a raw SQL query too slow for its interval says so, blocks save, and switches in one click", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(TEMPLATED)
					edited(s, () => s.click(button("SQL")))
					s.loaded("preview", timedPreview(7_800))
					s.expect(text("Too slow for 1-minute checks, fits 5-minute checks.")).toExist()
					s.expect(text("Line 4: ")).toExist()
					s.expect(
						text(
							"Over or too close to the 5 s this interval allows. Checking less often allows a slower query.",
						),
					).toExist()
					edited(s, () => s.click(button("Check every 5 min")))
					s.expect(interval).toHaveText(/5 min/)
					s.expect(text("Fits checks every 5 min.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("editing a slowed-down rule says saving resets it, and keeps it in one click", () =>
		expect(
			run(
				Effect.gen(function* () {
					const notice = text(
						"Checked every 5 min because its query kept hitting its limit. Saving resets this unless you keep it.",
					)
					const s = yield* given({
						...EDITING,
						rules: [ruleRow(2, { slowed_interval_minutes: 5 })],
					})
					s.click(button(/^Alert when: /))
					focused(s, sentenceCardHeadingId("condition"))
					s.expect(notice).toExist()
					edited(s, () => s.click(button("Keep 5 min")))
					s.expect(notice).toBeAbsent()
					s.expect(interval).toHaveText(/5 min/)
				}),
			),
		).resolves.toBeUndefined())

	it("an edit whose rules sync gave up says so, with a reload, instead of a skeleton", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { ruleId: ruleRow(2).id }, isRulesLoadFailed: true })
					s.expect(text("Couldn't load alert rules")).toExist()
					s.click(button("Try again"))
					s.expectExact(ReloadPage)
					s.resolve(ReloadPage, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("editing a rule a newer build saved stops with a reload instead of a blank create", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						...EDITING,
						rules: [ruleRow(2, { signal_type: "a_future_signal" })],
					})
					s.expect(text("This rule needs a newer version of Maple")).toExist()
					s.click(button("Try again"))
					s.expectExact(ReloadPage)
					s.resolve(ReloadPage, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("locks the SQL mode for a role that may manage alerts but not write SQL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...TEMPLATED, grants: Policy.withImplied(["alerts:manage"]) })
					s.expect(button("SQL")).toHaveAttribute("disabled")
					s.expect(button("Query builder")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined())
})
