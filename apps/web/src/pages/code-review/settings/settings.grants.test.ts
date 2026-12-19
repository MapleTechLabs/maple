// Every permission check the Foldkit Settings tab made, on the native page: `code_review:configure`
// locks the model, the rules and the switches; `code_review:auto_approve` locks automatic approval
// only where a save could turn it on.
import { GithubPrReviewSettingsResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { denialReason } from "../../../kit/session-grants"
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
	it("may pick the model and change the rules", async () => {
		for (const [_, grants] of EDITORS) {
			expect(Policy.can(grants, "code_review:configure"), String(_)).toBe(true)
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
				String(_),
			).resolves.toBeUndefined()
		}
	})

	it("sees the settings locked, with who may change them", async () => {
		for (const [_, grants] of READERS) {
			expect(Policy.can(grants, "code_review:configure"), String(_)).toBe(false)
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
				String(_),
			).resolves.toBeUndefined()
		}
	})

	it("blocks switch changes for readers", async () => {
		for (const [_, grants] of READERS) {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* story({ grants })
						const repo = STATUS.repositories[0]!
						s.send(
							Msg.ToggledRepo({
								repositoryId: repo.id,
								fullName: repo.fullName,
								isEnabled: false,
							}),
						)
						expect(argsOf(s, "codeReview/SetPrReview"), String(_)).toEqual([])
						expect(s.model.busy, String(_)).toEqual([])
					}),
				),
				String(_),
			).resolves.toBeUndefined()
		}
	})

	it("blocks model changes for readers", async () => {
		for (const [_, grants] of READERS) {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* story({ grants })
						s.send(Msg.PickedModel({ value: "openai/gpt-6.1-sol" }))
						expect(argsOf(s, "codeReview/SaveSettings"), String(_)).toEqual([])
						expect(s.model.isSavingModel, String(_)).toBe(false)
					}),
				),
				String(_),
			).resolves.toBeUndefined()
		}
	})

	it("the model select is disabled while a pick saves and an editor's switch flip writes once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ model: { isSavingModel: true } })
					s.expect(modelSelect).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()

		await expect(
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
		).resolves.toBeUndefined()
	})
})

describe("automatic approval", () => {
	const engineer = Policy.grantsOf(["org:engineer"])

	it("is locked for an engineer, who may still edit the other rules", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// stays free for an engineer where it is saved on, so they can turn it off
		await expect(
			run(
				Effect.gen(function* () {
					const settings = Schema.decodeSync(GithubPrReviewSettingsResponse)({
						settings: { defaults: { autoApprove: true } },
					})
					const s = yield* given({ grants: engineer, settings })
					s.expect(approval).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
