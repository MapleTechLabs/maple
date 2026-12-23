import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { deploymentDetail, deploymentsList, DEPLOYMENTS_NOW_MS } from "../../lab/deployments-fixture"
import { securityFixtureEnvelope } from "../security/fixtures"
import { DEPLOYMENTS_LIST_LIMIT } from "../../queries/deployments"
import { DeploymentsPageNoDeps } from "./DeploymentsPage"
import { DeploymentsMessage, ReadClock } from "./messages"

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
	it("says so when it lists only the newest deploys", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					assert.isDefined(changed)
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props(changed.id))
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded(
						"list",
						Arr.makeBy(DEPLOYMENTS_LIST_LIMIT, () => changed),
					)
					s.keepPending("detail")
					s.expect(
						Locator.text("Showing the newest 100 deploys. The API has the older ones."),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("opens the deploy the URL names and lists what it changed against the one before", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					assert.isDefined(changed)
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props(changed.id))
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded("list", deploymentsList)
					s.loaded("detail", detailOf(changed.id))
					s.loaded("traffic", { before: [], after: [] })
					s.expect(Locator.text("What changed")).toExist()
					s.expect(Locator.text("Resources mapped to services")).toExist()
					s.expect(Locator.text("Cloudflare Worker")).toExist()
					s.expect(Locator.text("api → shop-api")).toExist()
					s.expect(Locator.text("api → search")).toExist()
					s.expect(Locator.text("versionId changed")).toExist()
					s.expect(HtmlLocator.role("img", { name: /^\d+ bindings, listed below$/ })).toExist()
					s.expect(Locator.text("api → search (SEARCH)")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// opens the newest deploy without an id, and says what a failed deploy left part way
		await expect(
			run(
				Effect.gen(function* () {
					assert.isDefined(failed)
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded("list", deploymentsList)
					s.loaded("detail", detailOf(failed.id))
					const baseline = {
						service: "shop-api",
						spans: 100,
						errors: 0,
						errorTypes: [],
						versioned: 100,
						matched: 0,
						p95Ms: 35,
						lastRevision: "prev",
					}
					const traffic = {
						before: [baseline],
						after: [{ ...baseline, errors: 8, errorTypes: ["TimeoutError"], matched: 85 }],
					}
					s.loaded("traffic", traffic, { waiting: true })
					s.expect(Locator.text("Checking traffic on each service…")).toExist()
					s.expect(Locator.text("Partial rollout")).toBeAbsent()
					for (const before of [
						[],
						[{ ...baseline, versioned: 0 }],
						[{ ...baseline, matched: 100 }],
					]) {
						s.loaded("traffic", { before, after: [{ ...baseline, matched: 100 }] })
						s.expect(Locator.text("Failed deploy · target revision observed")).toExist()
						s.expect(Locator.text("Partial rollout")).toBeAbsent()
					}
					s.loaded("traffic", { before: [], after: [{ ...baseline, versioned: 0 }] })
					s.expect(Locator.text("No versioned traffic for 4 targeted services")).toExist()
					s.loaded("traffic", {
						before: [],
						after: [
							...traffic.after,
							{ ...baseline, service: "shop-web" },
							{ ...baseline, service: "shop-emails", versioned: 0 },
						],
					})
					s.expect(
						Locator.text(
							"1 of 2 services with versioned traffic reported the target revision · 2 unknown",
						),
					).toExist()
					s.loaded("traffic", traffic)
					s.expect(Locator.text("Partial rollout")).toExist()
					s.expect(
						HtmlLocator.role("link", { name: "100 spans · View traces for shop-api" }),
					).toExist()
					s.expect(Locator.text("Errors up")).toExist()
					s.expect(Locator.text("New · TimeoutError ↗")).toExist()
					s.expect(Locator.text("1 resource with no recorded runtime binding")).toExist()
					s.expect(Locator.text("Failed")).toExist()
					s.expect(Locator.text("left updating when the deploy stopped")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// lets the API decide traffic access when the session could not name any grants
		await run(
			Effect.gen(function* () {
				assert.isDefined(failed)
				const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props(failed.id))
				s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
				s.loaded("grants", null).loaded("list", deploymentsList).loaded("detail", detailOf(failed.id))
				const trafficArgs = () =>
					Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "traffic"))?.args
				expect(trafficArgs()).toMatchObject({ id: failed.id, environment: "production" })
				s.loaded("traffic", { before: [], after: [] })
				s.expect(Locator.text("Service health")).toExist()
				s.loaded("grants", [])
				expect(trafficArgs()).toMatchObject({ id: failed.id, environment: "production" })
				s.loadFailed("traffic", {
					_tag: "@maple/http/v2/InsufficientPermissionsError",
					type: "permission_error",
					code: "insufficient_permissions",
					title: "Permission required",
					message: "This needs the telemetry:read permission.",
					retryable: false,
					recovery: "request_access",
				})
				s.expect(Locator.text("Your role can't see deployment traffic.")).toExist()
				s.expect(Locator.text("Runtime wiring")).toExist()
			}),
		)
	})

	it("tells a custom role without deployments:read why, and never asks for the list", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", ["telemetry:read"])
					assert.throws(() => s.loaded("list", deploymentsList))
					s.expect(Locator.text("Your role can't see deployments")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// shows the denial, not an error, when the API refuses a session that named no permissions
		await expect(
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
		).resolves.toBeUndefined()

		// shows how to record one when none is recorded
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DeploymentsPageNoDeps, props())
					s.resolve(ReadClock, DeploymentsMessage.ReadClock({ nowMs: DEPLOYMENTS_NOW_MS }))
					s.loaded("grants", Policy.allPermissions)
					s.loaded("list", [])
					s.expect(Locator.text("No deployments recorded yet")).toExist()
					s.expect(Locator.text("maple deployments record", { exact: false })).toExist()
					// A CI runner has no login: the snippet names what it needs instead.
					s.expect(Locator.text("MAPLE_API_TOKEN: an API key", { exact: false })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
