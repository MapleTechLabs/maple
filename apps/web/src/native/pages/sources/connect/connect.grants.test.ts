// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// With a session (Clerk), connecting a source follows the session's `sources:manage`.
import * as Policy from "@maple/domain/policy"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { button, givenPage, link, run, text } from "./connect-scene"

const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const ENGINEER = Policy.grantsOf(["org:engineer"])

describe("/sources/new grants", () => {
	it("the roles the tests use hold sources:manage as the policy says", () => {
		expect(Policy.can(MEMBER, "sources:manage")).toBe(false)
		expect(Policy.can(ANALYST, "sources:manage")).toBe(false)
		expect(Policy.can(ENGINEER, "sources:manage")).toBe(true)
	})

	it("a member opening a push form is told who can connect, with no form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ platform: "nodejs", grants: MEMBER })
					s.expect(text("Your role can't connect sources")).toExist()
					s.expect(link("View sources")).toHaveAttribute("href", "/sources")
					s.expect(button("Create source")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst opening an integration's step is told the same, with no flow", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ integration: "cloudflare", grants: ANALYST })
					s.expect(text("Your role can't connect sources")).toExist()
					s.expect(button("Continue")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer gets the picker and the push form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const picker = yield* givenPage({ grants: ENGINEER })
					picker.expect(text("Your role can't connect sources")).toBeAbsent()
					picker.expect(HtmlLocator.role("textbox", { name: "Search sources" })).toExist()
					const form = yield* givenPage({ platform: "nodejs", grants: ENGINEER, list: [] })
					form.expect(button("Create source")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
