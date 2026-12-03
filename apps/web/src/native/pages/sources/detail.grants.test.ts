// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { CLOUDFLARE, RULED } from "./detail-fixture-data"
import { button, givenDetail, link, run, text } from "./detail-scene"

// Anyone reads a source; `sources:manage` changes it, `integrations:manage` the integration behind it.
const ANALYST = Policy.grantsOf(["org:analyst"])
const ENGINEER = Policy.grantsOf(["org:engineer"])
const settingsTab = HtmlLocator.role("tab", { name: "Settings" })
const denial = HtmlLocator.role("group", { name: Policy.denialFor("sources:manage").message })

describe("source detail grants", () => {
	it("an analyst reads the source with its actions locked and no Settings tab", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: RULED, grants: ANALYST })
					s.expect(button(/Pause/)).toBeDisabled()
					s.expect(button(/Roll token/)).toBeDisabled()
					s.expect(denial).toExist()
					s.expect(settingsTab).toBeAbsent()
					s.expect(link("Edit rules")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst sent to Settings lands on the overview", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: RULED, tab: "settings", grants: ANALYST })
					s.expect(text("Volume, last 24 hours")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer pauses, rolls and edits", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: RULED, grants: ENGINEER })
					s.expect(button(/Roll token/)).toBeDisabled(false)
					s.expect(settingsTab).toExist()
					s.expect(link("Edit rules")).toExist()
					s.expect(denial).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an integration's own actions need integrations:manage, its pause sources:manage", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: CLOUDFLARE, grants: ANALYST })
					s.expect(button(/Pause/)).toBeDisabled()
					s.expect(button("Delete source")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
