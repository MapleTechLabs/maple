// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the editor offers by permission: SQL needs `query:sql`, a new destination `alerts:manage`.
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { button, given, run, TEMPLATED, text } from "./scene"
import { ANALYST, ENGINEER } from "./states"

const NEW: typeof TEMPLATED = { ...TEMPLATED, search: {}, destinations: [], rules: [] }

describe("alert rule editor grants", () => {
	it("an engineer may write SQL and add destinations", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...NEW, grants: ENGINEER })
					s.expect(button("SQL")).toHaveAttribute("disabled", false)
					s.expect(text("No one is notified yet")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an analyst cannot add a destination, and is told who can", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...NEW, grants: ANALYST })
					s.expect(text("No destinations exist yet, and only an org admin can add one.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("managing alerts without SQL keeps every other mode open", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...NEW, grants: Policy.withImplied(["alerts:manage"]) })
					s.expect(button("SQL")).toHaveAttribute("disabled")
					s.expect(button("Built-in")).toHaveAttribute("disabled", false)
					s.expect(button("Anomaly")).toHaveAttribute("disabled", false)
					s.expect(text("No one is notified yet")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
