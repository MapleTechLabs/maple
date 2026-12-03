// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { securityFixtureEnvelope } from "../fixtures"
import { DetectionFormPageNoDeps } from "./DetectionFormPage"

// Detections are written with `audit_log:read`: the session's grants decide whether the editor opens.
const props = { ...securityFixtureEnvelope("org_grants"), search: {} }

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const createButton = HtmlLocator.role("button", { name: "Create detection" })
const denied = Locator.text(Policy.denialFor("audit_log:read").message)

describe("security detection editor grants", () => {
	it.each([
		["an admin", Policy.allPermissions],
		["a role holding only audit_log:read", ["audit_log:read"] satisfies ReadonlyArray<Policy.Permission>],
	] as const)("%s gets the form", (_, grants) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionFormPageNoDeps, props)
					s.loaded("grants", grants)
					s.loaded("destinations", [])
					s.expect(createButton).toExist()
					s.expect(denied).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it.each([
		["an engineer", Policy.grantsOf(["org:engineer"])],
		["an analyst", Policy.grantsOf(["org:analyst"])],
	] as const)("%s is told why, and gets no form", (_, grants) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionFormPageNoDeps, props)
					s.loaded("grants", grants)
					s.loaded("destinations", [])
					s.expect(denied).toExist()
					s.expect(createButton).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined(),
	)
})
