// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { detectionsOf } from "../../../../lab/security-detections-fixture"
import { SECURITY_NOW_MS, securityFixtureEnvelope } from "../fixtures"
import { DetectionsPageNoDeps } from "./DetectionsPage"

// Detections are read and changed with `audit_log:read`: the session's grants decide whether the
// list is asked for at all.
const props = securityFixtureEnvelope("org_grants")
const LIST = detectionsOf(SECURITY_NOW_MS)

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const table = HtmlLocator.role("table", { name: "Detections" })
const adminsOnly = Locator.text("Your role can't see or change detections")
const newDetection = HtmlLocator.role("link", { name: "New detection" })

describe("security detections grants", () => {
	it.each([
		["an admin", Policy.allPermissions],
		["a role holding only audit_log:read", ["audit_log:read"] satisfies ReadonlyArray<Policy.Permission>],
	] as const)("%s reads the list and can add one", (_, grants) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.loaded("grants", grants)
					s.loaded("list", LIST)
					s.expect(table).toExist()
					s.expect(newDetection).toExist()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it.each([
		["an engineer", Policy.grantsOf(["org:engineer"])],
		["an analyst", Policy.grantsOf(["org:analyst"])],
	] as const)("%s is told why, and the list is never asked for", (_, grants) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.loaded("grants", grants)
					assert.throws(() => s.loaded("list", LIST))
					s.expect(adminsOnly).toExist()
					s.expect(
						Locator.text(Policy.denialFor("audit_log:read").message, { exact: false }),
					).toExist()
					s.expect(newDetection).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined(),
	)
})
