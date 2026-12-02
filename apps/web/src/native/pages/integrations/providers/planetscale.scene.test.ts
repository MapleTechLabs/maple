// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// PlanetScale's card in a Story and an HtmlScene: Edit data, webhook and metrics health, the feature
// switches, the first-metrics watch, connects and grants. Ports `planetscale.scene.test.ts`.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { PlanetscaleCardMessage as Msg } from "./planetscale"
import { planetscaleProps, seededPlanetscaleCard } from "./planetscale-fixtures"
import { SavePlanetscaleFeatures, SelectPlanetscaleOrganization } from "./planetscale-model"
import {
	PS_DATABASES,
	PS_DEGRADED,
	PS_EVENTS_OFF,
	PS_LIVE,
	PS_ORGANIZATIONS,
	PS_PENDING_ORG,
	PS_STARTING,
	PS_WEBHOOKS_REAUTH,
	type PlanetscaleCase,
} from "./planetscale-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })
const heading = (name: string) => HtmlLocator.role("heading", { name })
const reread = RetryStatuses.make({ names: ["planetscale"] })

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const keysOf = (subscriptions: ReadonlyArray<string>, name: string) =>
	Arr.filter(subscriptions, Str.startsWith(`${name}:`))

/** The grant is stored, so the card reads the organizations it reaches. */
const isAuthorized = (c: PlanetscaleCase) =>
	c.status !== undefined && "ok" in c.status && (c.status.ok.connected || c.status.ok.pending_org_selection)

const LIVE: PlanetscaleCase = { status: { ok: PS_LIVE }, databases: { ok: PS_DATABASES } }

const given = (c: PlanetscaleCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededPlanetscaleCard(c), planetscaleProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		if (c.databases === undefined) s.keepPending("databases")
		else if ("ok" in c.databases) s.loaded("databases", c.databases.ok)
		if (isAuthorized(c)) s.loaded("organizations", PS_ORGANIZATIONS)
		return s
	})

const story = (c: PlanetscaleCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededPlanetscaleCard(c), planetscaleProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.databases === undefined) s.keepPending("databases")
		else if ("ok" in c.databases) s.loaded("databases", c.databases.ok)
		if (isAuthorized(c)) s.loaded("organizations", PS_ORGANIZATIONS)
		return s
	})

describe("PlanetScale card", () => {
	it("an organization still to be picked sends the source page back to the connect flow", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: PS_PENDING_ORG } })
					s.expect(text("no organization is picked yet")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Reconnect" })).toHaveAttribute(
						"href",
						"/sources/new?integration=planetscale",
					)
					const t = yield* given({ status: { failed: FAILURE } })
					t.click(button("Try again")).emitted(
						ProviderCardEvents.ClickedRetryStatus({ name: "planetscale" }),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Edit data opens on the saved binding; a save goes out once, then closes and toasts its name", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.send(Msg.ClickedEditData())
					expect(s.model.isPickerOpen).toBe(true)
					expect(s.model.selectedOrg).toBe("acme")
					expect(s.model.excludeBranches.value).toBe("pr-*")
					s.send(Msg.SelectedOrganization({ name: "acme-labs" }))
					s.send(Msg.ChangedBranches({ field: "include", value: "main,\n staging ," }))
					s.send(Msg.SubmittedOrganization()).expectExact(SelectPlanetscaleOrganization)
					expect(argsOf(s)).toEqual([
						{
							organization: "acme-labs",
							includeBranches: ["main", "staging"],
							excludeBranches: ["pr-*"],
						},
					])
					s.keepPending(SelectPlanetscaleOrganization)
					// A second submit, or Escape, while the save is out does nothing.
					s.send(Msg.SubmittedOrganization())
					s.send(Msg.ClosedPicker())
					expect(s.pending).toHaveLength(1)
					expect(s.model.isPickerOpen).toBe(true)
					s.resolve(SelectPlanetscaleOrganization, Component.noop).expectExact(
						ShowToast.make({
							type: "success",
							title: "PlanetScale organization acme-labs connected",
							description: "",
						}),
					)
					expect(s.model.isPickerOpen).toBe(false)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save keeps the dialog open and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.send(Msg.ClickedEditData())
					s.send(Msg.SubmittedOrganization()).expectExact(SelectPlanetscaleOrganization)
					s.fail(SelectPlanetscaleOrganization, FAILURE).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't connect PlanetScale organization",
							description: FAILURE.message,
						}),
					)
					expect(s.model.isPickerOpen).toBe(true)
					expect(s.model.isSelecting).toBe(false)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the webhook row offers Reconnect when the grant predates webhooks, and hides while events are off", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...LIVE, status: { ok: PS_WEBHOOKS_REAUTH } })
					s.expect(text("Needs attention")).toExist()
					s.click(button("Reconnect")).emitted(ProviderCardEvents.ClickedConnect())
					const t = yield* given(LIVE)
					t.expect(heading("Webhooks")).toExist()
					t.expect(button("Reconnect")).toBeAbsent()
					t.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
					const u = yield* given({ ...LIVE, status: { ok: PS_EVENTS_OFF } })
					u.expect(heading("Webhooks")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("metrics wait for the first poll, then stream, and surface a poll error", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: PS_STARTING } })
					s.expect(text("Starting")).toExist()
					s.expect(text("First poll, branch metrics")).toExist()
					const t = yield* given(LIVE)
					t.expect(text("Connected")).toExist()
					t.expect(text("metrics API every 5 minutes")).toExist()
					t.expect(HtmlLocator.role("link", { name: "View databases" })).toHaveAttribute(
						"href",
						"/infra/planetscale",
					)
					const u = yield* given({ ...LIVE, status: { ok: PS_DEGRADED } })
					u.expect(text("Needs attention")).toExist()
					u.expect(text("The last poll failed: PlanetScale answered 503")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
