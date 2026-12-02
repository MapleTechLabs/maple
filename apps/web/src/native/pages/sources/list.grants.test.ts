// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { BILLING, DEFAULT_SOURCE, SOURCES } from "./fixture-data"
import { button, givenList, link, run, text } from "./list-scene"

// With a session (Clerk), connecting and resuming follow the session's `sources:manage`.
const ANALYST = Policy.grantsOf(["org:analyst"])
const ENGINEER = Policy.grantsOf(["org:engineer"])
const denial = HtmlLocator.role("group", { name: Policy.denialFor("sources:manage").message })

describe("sources list grants", () => {
	it("an analyst reads every source, with Connect source locked and no Resume", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: SOURCES, grants: ANALYST })
					s.expect(link(BILLING.name)).toExist()
					s.expect(link("Connect source")).toBeAbsent()
					s.expect(button("Connect source")).toBeDisabled()
					s.expect(denial).toExist()
					s.expect(button(/^Resume/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst with no source added is told who can add one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [DEFAULT_SOURCE], grants: ANALYST })
					s.expect(text("No sources added yet")).toExist()
					s.expect(text("Connect your first source")).toBeAbsent()
					s.expect(button("Connect source")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer connects and resumes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: SOURCES, grants: ENGINEER })
					s.expect(link("Connect source")).toHaveAttribute("href", "/sources/new")
					s.expect(button(`Resume: ${BILLING.name}`)).toBeDisabled(false)
					s.expect(denial).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
