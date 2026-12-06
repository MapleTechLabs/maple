// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { deploymentDetail, deploymentsList } from "../../../lab/deployments-fixture"
import { securityFixtureEnvelope } from "../security/fixtures"
import { DeploymentsPageNoDeps } from "./DeploymentsPage"
import { DeploymentsMessage, ReadClock } from "./messages"
import { DEPLOYMENTS_NOW_MS } from "../../../lab/deployments-fixture"

// The page reads deploys only for a role that records them, opens the newest unless the URL names
// one, and shows what that deploy changed.

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (id?: string) => ({ ...securityFixtureEnvelope("org_deployments"), search: { id } })
const [failed, , changed] = deploymentsList

/** The fixture's detail for a deploy it lists; a missing one is a broken fixture. */
const detailOf = (id: string) => {
	const detail = deploymentDetail(id)
	assert.isDefined(detail)
	return detail
}

describe("deployments page", () => {
	it("opens the deploy the URL names and lists what it changed against the one before", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.isDefined(changed)
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props(changed.id))
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded("list", deploymentsList)
					s.loaded("detail", detailOf(changed.id))
					s.expect(Locator.text("What changed")).toExist()
					s.expect(Locator.text("api → search")).toExist()
					s.expect(Locator.text("versionId changed")).toExist()
					s.expect(HtmlLocator.role("img", { name: /^\d+ bindings, listed below$/ })).toExist()
					s.expect(Locator.text("api → search (SEARCH)")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("opens the newest deploy without an id, and says what a failed deploy left part way", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.isDefined(failed)
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded("list", deploymentsList)
					s.loaded("detail", detailOf(failed.id))
					s.expect(Locator.text("Failed")).toExist()
					s.expect(Locator.text("left updating when the deploy stopped")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("tells a custom role without deployments:read why, and never asks for the list", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", ["telemetry:read"])
					assert.throws(() => s.loaded("list", deploymentsList))
					s.expect(Locator.text("Your role can't see deployments")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("shows the denial, not an error, when the API refuses a session that named no permissions", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", [])
					s.loadFailed("list", {
						_tag: "@maple/http/v2/InsufficientPermissionsError",
						type: "permission_error",
						code: "insufficient_permissions",
						title: "Permission required",
						message: "This needs the deployments:read permission.",
						retryable: false,
						recovery: "request_access",
					})
					s.expect(Locator.text("Your role can't see deployments")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("shows how to record one when none is recorded", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded("list", [])
					s.expect(Locator.text("No deployments recorded yet")).toExist()
					s.expect(Locator.text("maple deployments record", { exact: false })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
