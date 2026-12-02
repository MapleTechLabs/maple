// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { auditEventsOf, auditSourcesOf } from "../../../../lab/security-audit-log-fixture"
import { SECURITY_NOW_MS, securityFixtureEnvelope } from "../fixtures"
import { AuditLogPageNoDeps } from "./AuditLogPage"

// The audit trail is read with `audit_log:read`: the session's grants decide whether the events and
// the sources are asked for at all.
const props = { ...securityFixtureEnvelope("org_grants"), search: {} }
const PAGE = auditEventsOf(SECURITY_NOW_MS)

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const table = HtmlLocator.role("table", { name: "Audit events" })
const denied = Locator.text(Policy.denialFor("audit_log:read").message)

describe("security audit log grants", () => {
	it.each([
		["an admin", Policy.allPermissions],
		["a role holding only audit_log:read", ["audit_log:read"] satisfies ReadonlyArray<Policy.Permission>],
	] as const)("%s reads the events and the sources", (_, grants) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AuditLogPageNoDeps, props)
					s.loaded("grants", grants)
					s.loaded("clock", SECURITY_NOW_MS)
					s.loaded("events", [PAGE])
					s.loaded("sources", auditSourcesOf(SECURITY_NOW_MS))
					s.expect(table).toExist()
					s.expect(HtmlLocator.role("list", { name: "Audit log sources" })).toExist()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it.each([
		["an engineer", Policy.grantsOf(["org:engineer"])],
		["an analyst", Policy.grantsOf(["org:analyst"])],
	] as const)("%s is told why, and nothing is asked of the API", (_, grants) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AuditLogPageNoDeps, props)
					s.loaded("grants", grants)
					s.keepPending("clock")
					assert.throws(() => s.loaded("events", [PAGE]))
					assert.throws(() => s.loaded("sources", auditSourcesOf(SECURITY_NOW_MS)))
					s.expect(denied).toExist()
					s.expect(table).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined(),
	)
})
