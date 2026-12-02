// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import { ReadSettingsClock, SettingsPageMessage, SettingsPageNoDeps } from "../page/SettingsPage"
import { apiKeyRowPermissions } from "../../../../page/settings/kit/api-key-permissions"
import { fixtureKeys, VIEWER_ID } from "./fixture-keys"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string) => HtmlLocator.role("button", { name })

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const ENGINEER = [...MEMBER, "api_keys:create_restricted" as const]
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
const MODEL = { nowMs: 0, deniedTab: null, keysCreate: null, isMembersInviteOpen: false }

const canCreateApi = (grants: ReadonlyArray<Policy.Permission>) =>
	Policy.can(grants, "api_keys:manage") || Policy.can(grants, "api_keys:create_restricted")

describe("/settings Keys grants", () => {
	it.each([
		["an admin", ADMIN],
		["an engineer", ENGINEER],
		["a member", MEMBER],
		["an analyst", ANALYST],
	] as const)(
		"%s gets the API key split button only with `api_keys:manage` or `api_keys:create_restricted`",
		async (_name, grants) => {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "keys" }),
						)
						s.given(MODEL, { session: sessionOf(grants), customer: PLAIN })
						if (canCreateApi(grants)) {
							s.expect(button("New key")).toExist()
							s.expect(button("Choose key type")).toExist()
							s.expect(button("Create MCP key")).toBeAbsent()
						} else {
							s.expect(button("New key")).toBeAbsent()
							s.expect(button("Create MCP key")).toBeDisabled(false)
						}
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it("an unconfirmed role creates no key", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SettingsPageNoDeps, settingsFixtureProps({ tab: "keys" }))
					s.given(MODEL, { customer: PLAIN })
					s.loadFailed("session", toLoadFailure(new Error("down")))
					s.expect(button("Create MCP key")).toBeDisabled()
					s.expect(button("New key")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each([
		[ADMIN, "standard"],
		[ENGINEER, "standard"],
		[MEMBER, "mcp"],
	] as const)("the header's create opens the key kind the role may make", async (grants, kind) => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* Story.make(SettingsPageNoDeps, settingsFixtureProps({ tab: "keys" }))
					s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
					s.loaded("session", { ...sessionOf(grants), userId: VIEWER_ID })
					s.loaded("customer", PLAIN)
					s.send(SettingsPageMessage.ClickedCreateKey())
					expect(s.model.keysCreate).toBe(kind)
					s.send(SettingsPageMessage.ClosedKeysCreate())
					expect(s.model.keysCreate).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("row actions follow `api_keys:manage`, `api_keys:create_restricted` and who made the key", () => {
		const [ci, grafana, claude, , , phone] = fixtureKeys()
		const can = (grants: ReadonlyArray<Policy.Permission>, key: typeof ci) =>
			key === undefined
				? null
				: apiKeyRowPermissions(key, {
						canManageKeys: Policy.can(grants, "api_keys:manage"),
						canCreateRestricted: Policy.can(grants, "api_keys:create_restricted"),
						userId: VIEWER_ID,
					})
		expect(can(ADMIN, grafana)).toEqual({ canRoll: true, canRevoke: true })
		expect(can(ENGINEER, ci)).toEqual({ canRoll: true, canRevoke: true })
		expect(can(ENGINEER, grafana)).toEqual({ canRoll: false, canRevoke: false })
		expect(can(MEMBER, claude)?.canRoll).toBe(false)
		expect(can(MEMBER, phone)?.canRevoke).toBe(true)
	})
})
