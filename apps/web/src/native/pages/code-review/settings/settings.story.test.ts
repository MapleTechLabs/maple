// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Settings tab's update tests, on the native page.
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { RulesFormMessage as Form } from "../rules-form/form"
import {
	RefreshGithubStatus,
	RefreshPrReviewSettings,
	SaveCodeReviewSettings,
	SetCodeReviewPrReview,
} from "./commands"
import { SettingsMessage as Msg } from "./def"
import { argsOf, given, role, run, story, text } from "./scene"
import { REPO_CONFIG, STATUS } from "./states"
import { failure } from "../analytics/states"

const SAVE = "codeReview/SaveSettings"
const [CHECKOUT, PAYMENTS] = STATUS.repositories
const pickHaiku = Msg.PickedModel({ value: "openai/gpt-6.1-sol" })
const typed = (value: string) =>
	Msg.GotDefaultsForm({ message: Form.ChangedText({ field: "instructions", value }) })
const saveRules = Msg.GotDefaultsForm({ message: Form.ClickedSave() })

const noop = Component.noop
const savedModel = Msg.SettledSaveSettings({ purpose: "model", label: "GPT-6.1 Sol", failure: null })
const savedRules = Msg.SettledSaveSettings({ purpose: "defaults", label: "", failure: null })

describe("code review settings", () => {
	it("picking a model saves it with the defaults riding along, and the select stays on the saved one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(pickHaiku).expectExact(SaveCodeReviewSettings)
					expect(argsOf(s, SAVE)).toEqual([
						expect.objectContaining({
							purpose: "model",
							settings: expect.objectContaining({
								model: "openai/gpt-6.1-sol",
								defaults: expect.objectContaining({ instructions: "Check OrgId." }),
							}),
						}),
					])
					assert.isTrue(s.model.isSavingModel)
					s.resolve(SaveCodeReviewSettings, savedModel)
					assert.isFalse(s.model.isSavingModel)
					s.resolve(RefreshPrReviewSettings, noop).resolve(ShowToast, noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a rules save during a model save waits for it, then writes both changes", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(pickHaiku).expectExact(SaveCodeReviewSettings).keepPending(SaveCodeReviewSettings)
					s.send(typed("Be terse.")).send(saveRules)
					// Still the one save in flight: the rules wait behind it.
					expect(argsOf(s, SAVE)).toHaveLength(1)
					s.resolve(SaveCodeReviewSettings, savedModel)
					expect(argsOf(s, SAVE)).toEqual([
						{
							purpose: "defaults",
							label: "",
							settings: expect.objectContaining({
								model: "openai/gpt-6.1-sol",
								defaults: expect.objectContaining({ instructions: "Be terse." }),
							}),
						},
					])
					expect(argsOf(s, "codeReview/RefreshSettings")).toEqual([])
					s.resolve(ShowToast, noop).resolve(SaveCodeReviewSettings, savedRules)
					expect(argsOf(s, "codeReview/RefreshSettings")).toHaveLength(1)
					s.resolve(RefreshPrReviewSettings, noop).resolve(ShowToast, noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed save rolls back to the last confirmed value, not the stale read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					// A lands, then B goes out before the settings re-read answers, with a model pick queued behind it.
					s.send(typed("Rules A.")).send(saveRules).resolve(SaveCodeReviewSettings, savedRules)
					s.resolve(RefreshPrReviewSettings, noop).resolve(ShowToast, noop)
					s.send(typed("Rules B.")).send(saveRules).keepPending(SaveCodeReviewSettings)
					s.send(pickHaiku)
					expect(argsOf(s, SAVE)).toHaveLength(1)
					s.resolve(
						SaveCodeReviewSettings,
						Msg.SettledSaveSettings({ purpose: "defaults", label: "", failure }),
					)
					expect(argsOf(s, SAVE)).toEqual([
						{
							purpose: "model",
							label: expect.any(String),
							settings: expect.objectContaining({
								model: "openai/gpt-6.1-sol",
								defaults: expect.objectContaining({ instructions: "Rules A." }),
							}),
						},
					])
					s.resolve(SaveCodeReviewSettings, savedModel)
					s.resolve(RefreshPrReviewSettings, noop).resolve(ShowToast, noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a switch's re-read follows its write, with no toast over the rows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					const repositoryId = CHECKOUT!.id
					const toggle = Msg.ToggledRepo({
						repositoryId,
						fullName: CHECKOUT!.fullName,
						isEnabled: false,
					})
					s.send(toggle).expectExact(SetCodeReviewPrReview).keepPending(SetCodeReviewPrReview)
					// One write while it is in flight.
					s.send(toggle)
					expect(argsOf(s, "codeReview/SetPrReview")).toHaveLength(1)
					s.resolve(SetCodeReviewPrReview, Msg.SettledSetPrReview({ repositoryId, failure: null }))
					expect(argsOf(s, "app/ShowToast")).toEqual([])
					assert.deepStrictEqual(s.model.busy, [])
					s.resolve(RefreshGithubStatus, noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed switch goes back and says why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					const repositoryId = CHECKOUT!.id
					s.send(Msg.ToggledRepo({ repositoryId, fullName: CHECKOUT!.fullName, isEnabled: false }))
					s.resolve(SetCodeReviewPrReview, Msg.SettledSetPrReview({ repositoryId, failure }))
					assert.deepStrictEqual(s.model.optimistic, {})
					s.resolve(ShowToast, noop)
				}),
			),
		).resolves.toBeUndefined())

	it("repository A's late save neither re-keys nor settles repository B's open rules", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ClickedConfigure({ repositoryId: CHECKOUT!.id })).loaded(
						"repoConfig",
						REPO_CONFIG,
					)
					s.send(Msg.ClickedConfigure({ repositoryId: PAYMENTS!.id })).loaded(
						"repoConfig",
						REPO_CONFIG,
					)
					const form = s.model.repoForm
					s.send(
						Msg.SettledSaveRepoConfig({
							repositoryId: CHECKOUT!.id,
							fullName: CHECKOUT!.fullName,
							failure: null,
						}),
					).expectExact(ShowToast)
					expect(argsOf(s, "app/ShowToast")).toEqual([
						expect.objectContaining({ title: `Rules saved for ${CHECKOUT!.fullName}` }),
					])
					assert.strictEqual(s.model.configuring, PAYMENTS!.id)
					assert.strictEqual(s.model.repoForm, form)
					s.resolve(ShowToast, noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the status pins the reviewed repositories on entry", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					assert.deepStrictEqual(s.model.repoList.pinned, [CHECKOUT!.id, PAYMENTS!.id])
				}),
			),
		).resolves.toBeUndefined())
})

describe("code review settings, drawn", () => {
	it("the default rules show the saved settings once they are in", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(role("textbox", { name: "Instructions" })).toHaveValue("Check OrgId.")
					s.expect(role("spinbutton", { name: "Daily limit per repository" })).toHaveValue("40")
				}),
			),
		).resolves.toBeUndefined())

	it("Configure opens the repository's rules over the organization's", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(role("button", { name: `Configure ${CHECKOUT!.fullName}` })).loaded(
						"repoConfig",
						REPO_CONFIG,
					)
					s.expect(text("Repository rules")).toExist()
					s.expect(role("textbox", { name: "Additional instructions" })).toHaveValue(
						"Payments code: check idempotency keys.",
					)
				}),
			),
		).resolves.toBeUndefined())
})
