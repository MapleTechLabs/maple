// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { CostBudgetForbiddenError, LimitedRoleError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { BudgetFormMessage as Msg, SaveCostBudget } from "./messages"
import { create, given, run, text, textbox } from "./scene"
import { MEMBER } from "../budgets/states"

const DENIAL = text(Policy.denialFor("slos:manage").message)

describe("cost budget editor grants", () => {
	it("a member is told who can change budgets and is shown no form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: MEMBER })
					s.expect(DENIAL).toExist()
					s.expect(create).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	// An analyst holds no permission at all: an empty answer is a refusal, not a failed read.
	it("an analyst is refused like a member", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: Policy.grantsOf(["org:analyst"]) })
					s.expect(DENIAL).toExist()
					s.expect(create).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("before the session answers the editor says nothing about access, and shows no form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: "pending" })
					s.expect(DENIAL).toBeAbsent()
					s.expect(create).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	// A failed session read is neither: the editor shows and the API decides on save.
	it("a session that could not be read refuses no one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: null })
					s.expect(DENIAL).toBeAbsent()
					s.expect(create).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a write the API refuses for the viewer's role replaces the form", async () => {
		const refusals = [
			new CostBudgetForbiddenError({ message: "Managing alerts needs the engineer role" }),
			new LimitedRoleError({ message: "Analysts cannot change the organization" }),
		]
		await expect(
			run(
				Effect.forEach(refusals, (refusal) =>
					Effect.gen(function* () {
						const s = yield* given({ grants: null })
						s.type(textbox("Name"), "x")
						s.type(textbox("Amount"), "1")
						s.click(create).expectExact(SaveCostBudget)
						s.resolve(SaveCostBudget, Msg.FailedSave({ failure: toLoadFailure(refusal) }))
						s.expect(DENIAL).toExist()
						s.expect(create).toBeAbsent()
					}),
				).pipe(Effect.asVoid),
			),
		).resolves.toBeUndefined()
	})

	it("without a session (self-hosted) the form is open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ isSelfHosted: true })
					s.expect(DENIAL).toBeAbsent()
					s.expect(create).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
