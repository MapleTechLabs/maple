// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Every permission check the Foldkit Settings tab made, on the native page: `code_review:configure`
// locks the model, the rules and the switches; `code_review:auto_approve` locks automatic approval
// only where a save could turn it on.
import { GithubPrReviewSettingsResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { denialReason } from "../../../../page/kit/session-grants"
import { RefreshGithubStatus, SetCodeReviewPrReview } from "./commands"
import { SettingsMessage as Msg } from "./def"
import { argsOf, given, role, run, story } from "./scene"
import { STATUS } from "./states"

const CONFIGURE_DENIAL = denialReason("code_review:configure")
const approval = role("switch", { name: "Approve low-risk pull requests" })
const modelSelect = role("combobox", { name: "Review model" })

const CONFIGURER: ReadonlyArray<Policy.Permission> = [
	...Policy.grantsOf(["org:member"]),
	"code_review:configure",
]

const EDITORS = [
	["an admin", Policy.grantsOf(["org:admin"])],
	["an engineer", Policy.grantsOf(["org:engineer"])],
	["a custom role with code_review:configure", CONFIGURER],
] as const

const READERS = [
	["a member", Policy.grantsOf(["org:member"])],
	["an analyst", Policy.grantsOf(["org:analyst"])],
] as const

describe("code review settings grants", () => {
	it.each(EDITORS)("%s may pick the model and change the rules", async (_, grants) => {
		expect(Policy.can(grants, "code_review:configure")).toBe(true)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants })
					s.expect(modelSelect).toBeDisabled(false)
					s.expect(role("switch", { name: "Review drafts" })).toHaveAttribute(
						"aria-disabled",
						false,
					)
					s.expect(role("switch", { name: /acme-shop\/checkout/ })).toHaveAttribute(
						"aria-disabled",
						false,
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each(READERS)("%s sees the settings locked, with who may change them", async (_, grants) => {
		expect(Policy.can(grants, "code_review:configure")).toBe(false)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants })
					s.expect(modelSelect).toBeDisabled()
					s.expect(role("group", { name: CONFIGURE_DENIAL })).toExist()
					s.expect(role("switch", { name: /acme-shop\/checkout/ })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each(READERS)("%s's switch flip writes nothing", async (_, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ grants })
					const repo = STATUS.repositories[0]!
					s.send(
						Msg.ToggledRepo({ repositoryId: repo.id, fullName: repo.fullName, isEnabled: false }),
					)
					expect(argsOf(s, "codeReview/SetPrReview")).toEqual([])
					expect(s.model.busy).toEqual([])
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each(READERS)("%s's model pick saves nothing", async (_, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ grants })
					s.send(Msg.PickedModel({ value: "openai/gpt-6.1-sol" }))
					expect(argsOf(s, "codeReview/SaveSettings")).toEqual([])
					expect(s.model.isSavingModel).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the model select is disabled while a pick saves", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ model: { isSavingModel: true } })
					s.expect(modelSelect).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("an editor's switch flip writes once", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					const repo = STATUS.repositories[0]!
					s.send(
						Msg.ToggledRepo({ repositoryId: repo.id, fullName: repo.fullName, isEnabled: false }),
					)
					s.expectExact(SetCodeReviewPrReview)
					s.resolve(
						SetCodeReviewPrReview,
						Msg.SettledSetPrReview({ repositoryId: repo.id, failure: null }),
					)
					s.resolve(RefreshGithubStatus, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("automatic approval", () => {
	const engineer = Policy.grantsOf(["org:engineer"])

	it("is locked for an engineer, who may still edit the other rules", () =>
		expect(
			run(
				Effect.gen(function* () {
					expect(Policy.can(engineer, "code_review:auto_approve")).toBe(false)
					const s = yield* given({ grants: engineer })
					s.expect(approval).toHaveAttribute("aria-disabled", "true")
					s.expect(role("switch", { name: "Review drafts" })).toHaveAttribute(
						"aria-disabled",
						false,
					)
					const admin = yield* given()
					admin.expect(approval).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined())

	it("stays free for an engineer where it is saved on, so they can turn it off", () =>
		expect(
			run(
				Effect.gen(function* () {
					const settings = Schema.decodeSync(GithubPrReviewSettingsResponse)({
						settings: { defaults: { autoApprove: true } },
					})
					const s = yield* given({ grants: engineer, settings })
					s.expect(approval).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined())
})
