// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { makeSnapshot } from "@maple/status-page/fixtures"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { NOW } from "../../../../page/kit/alert-test-rows"
import { summarizePage } from "../../../../page/status-pages/shared/derive"
import { statusPage } from "../../../../page/status-pages/shared/test-pages"
import { LIST_ORG_KEY } from "../list-states"
import { listFixtureProps } from "./fixtures"
import { LIST_INITIAL, ListPageNoDeps } from "./ListPage"

// With a session (Clerk), creating and deleting follow `status_pages:edit`.
const props = listFixtureProps("org_grants")
const MODEL = { ...LIST_INITIAL, nowMs: NOW, orgKey: Option.some(LIST_ORG_KEY) }
const PAGES = [summarizePage({ page: statusPage(), snapshot: makeSnapshot(), incidents: [] })]
const DENIAL = Policy.denialFor("status_pages:edit").message
const { role } = HtmlLocator

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("status pages list grants", () => {
	it.each([
		["org:member", false],
		["org:analyst", false],
		["org:engineer", true],
		["org:admin", true],
	] as const)("%s: the on-ramp's Create button follows status_pages:edit", async (preset, canEdit) => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ListPageNoDeps, props)
					s.given(MODEL, { pages: [], grants: Policy.grantsOf([preset]) })
					s.expect(role("link", { name: "Create a status page" }))[
						canEdit ? "toExist" : "toBeAbsent"
					]()
					s.expect(role("group", { name: DENIAL }))[canEdit ? "toBeAbsent" : "toExist"]()
					if (!canEdit) s.expect(role("button", { name: "Create a status page" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each([
		["org:member", false],
		["org:engineer", true],
	] as const)("%s: New status page in the header follows status_pages:edit", async (preset, canEdit) => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ListPageNoDeps, props)
					s.given(MODEL, { pages: PAGES, grants: Policy.grantsOf([preset]) })
					s.expect(role("link", { name: "New status page" }))[canEdit ? "toExist" : "toBeAbsent"]()
				}),
			),
		).resolves.toBeUndefined()
	})
})
