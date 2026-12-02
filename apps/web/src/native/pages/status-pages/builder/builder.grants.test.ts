// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator } from "@effect/ui/html/testing"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { drawn, entered, named, pendingNames, run } from "./builder-test-kit"
import { BuilderMessage as Msg } from "./messages"

// With a session (Clerk), creating a page follows `status_pages:edit`: the builder, the method
// choice and the create itself.
const { role } = HtmlLocator
const PRESETS = [
	["org:member", false],
	["org:analyst", false],
	["org:engineer", true],
	["org:admin", true],
] as const

describe("status page builder grants", () => {
	it.each(PRESETS)("%s: the builder follows status_pages:edit", (preset, canEdit) =>
		expect(
			run(
				Effect.gen(function* () {
					const grants = Policy.grantsOf([preset])
					const s = yield* drawn(entered([httpMonitor()], { grants }).model, [httpMonitor()], {
						grants,
					})
					s.expect(role("button", { name: "Publish page" }))[canEdit ? "toExist" : "toBeAbsent"]()
					s.expect(role("link", { name: "Back to status pages" }))[
						canEdit ? "toBeAbsent" : "toExist"
					]()
					s.expect(role("link", { name: "Change method" }))[canEdit ? "toExist" : "toBeAbsent"]()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it.each(PRESETS)("%s: the method choice follows status_pages:edit", (preset, canEdit) =>
		expect(
			run(
				Effect.gen(function* () {
					const grants = Policy.grantsOf([preset])
					const story = entered([httpMonitor()], { grants, setup: null })
					const s = yield* drawn(story.model, [httpMonitor()], { grants, setup: null })
					s.expect(role("link", { name: "Get the prompt" }))[canEdit ? "toExist" : "toBeAbsent"]()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it.each(PRESETS)("%s: Publish sends a create only with status_pages:edit", (preset, canEdit) => {
		const s = named(entered([httpMonitor()], { grants: Policy.grantsOf([preset]) })).send(
			Msg.ClickedSubmit({ mode: "publish" }),
		)
		expect(pendingNames(s).includes("statusPageBuilder/CreatePage")).toBe(canEdit)
	})
})
