// PlanetScale's card in a Story and an HtmlScene: Edit data, webhook and metrics health, the feature
// switches, the first-metrics watch, connects and grants. Ports `planetscale.scene.test.ts`.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"

import type { FlowProps } from "../../sources/connect/flow"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"

import { PlanetscaleCardMessage as Msg } from "./planetscale"
import { planetscaleProps, seededPlanetscaleCard } from "./planetscale-fixtures"
import { SavePlanetscaleFeatures, selectOrganizationRequest } from "./planetscale-model"
import {
	PS_DATABASES,
	PS_DEGRADED,
	PS_EVENTS_OFF,
	PS_INVENTORY_FAILING,
	PS_LIVE,
	PS_METRICS_OFF,
	PS_ORGANIZATIONS,
	PS_PENDING_ORG,
	PS_STARTING,
	PS_WEBHOOKS_FAILING,
	PS_WEBHOOKS_OPTIONAL,
	type PlanetscaleCase,
} from "./planetscale-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })
const heading = (name: string) => HtmlLocator.role("heading", { name })

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const keysOf = (subscriptions: ReadonlyArray<string>, name: string) =>
	Arr.filter(subscriptions, Str.startsWith(`${name}:`))

/** The grant is stored, so the card reads the organizations it reaches. */
const isAuthorized = (c: PlanetscaleCase) =>
	c.status !== undefined && "ok" in c.status && (c.status.ok.connected || c.status.ok.pending_org_selection)

const LIVE: PlanetscaleCase = { status: { ok: PS_LIVE }, databases: { ok: PS_DATABASES } }

const given = (c: PlanetscaleCase, flow?: FlowProps) =>
	Effect.gen(function* () {
		const props = planetscaleProps(c)
		const s = yield* HtmlScene.make(
			seededPlanetscaleCard(c),
			flow === undefined ? props : { ...props, flow },
		)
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

it("PlanetScale card", async () => {
	// an organization still to be picked sends the source page back to the connect flow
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

	// a read-only grant shows webhooks as optional with nothing to fix; the row hides while events are off
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ ...LIVE, status: { ok: PS_WEBHOOKS_OPTIONAL } })
				s.expect(text("Optional")).toExist()
				s.expect(text("Needs attention")).toBeAbsent()
				s.expect(button("Reconnect")).toBeAbsent()
				const f = yield* given({ ...LIVE, status: { ok: PS_WEBHOOKS_FAILING } })
				f.expect(text("Needs attention")).toExist()
				const t = yield* given(LIVE)
				t.expect(heading("Webhooks")).toExist()
				t.expect(button("Reconnect")).toBeAbsent()
				t.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
				const u = yield* given({ ...LIVE, status: { ok: PS_EVENTS_OFF } })
				u.expect(heading("Webhooks")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// metrics wait for the first poll, then stream, and surface a poll error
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
				// switched off, the silence is what was asked for
				const v = yield* given({ ...LIVE, status: { ok: PS_METRICS_OFF } })
				v.expect(text("Connected")).toExist()
				v.expect(text("Needs attention")).toBeAbsent()
				v.expect(text("Streaming branch metrics")).toBeAbsent()
				// metrics can be healthy while the database list is refused, and the card says why
				const w = yield* given({ ...LIVE, status: { ok: PS_INVENTORY_FAILING } })
				w.expect(text("Connected")).toExist()
				w.expect(text("PlanetScale answered 403")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("Go live says PlanetScale is live only while branch metrics are on", async () => {
	const live: FlowProps = { stage: "live", hasAddedTarget: false }
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given(LIVE, live)
				s.expect(text("PlanetScale is live")).toExist()
				const off = yield* given({ ...LIVE, status: { ok: PS_METRICS_OFF } }, live)
				off.expect(text("PlanetScale is live")).toBeAbsent()
				off.expect(text("PlanetScale is connected")).toExist()
				off.expect(text("Branch metrics are off")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("Connect counts the databases it has no chip for", async () => {
	const connect: FlowProps = { stage: "connect", hasAddedTarget: false }
	const databases = Arr.flatMap(Arr.range(0, 10), (index) =>
		Arr.map(Arr.take(PS_DATABASES.databases, 1), (database) => ({ ...database, name: `db-${index}` })),
	)
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given(
					{ ...LIVE, databases: { ok: { ...PS_DATABASES, databases } } },
					connect,
				)
				s.expect(text("db-7")).toExist()
				s.expect(text("db-8")).toBeAbsent()
				s.expect(text("+3 more")).toExist()
				const few = yield* given(LIVE, connect)
				few.expect(text(" more")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("PlanetScale card switches and watch", async () => {
	// turning events off saves that switch alone and locks the other until the re-read lands
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given(LIVE)
				s.expect(toggle("Events")).toHaveAttribute("aria-checked", "true")
				s.click(toggle("Events")).expectExact(SavePlanetscaleFeatures)
				expect(argsOf(s)).toEqual([{ flag: "eventsEnabled", enabled: false }])
				s.expect(toggle("Events")).toHaveAttribute("aria-checked", "false")
				s.expect(toggle("Branch metrics")).toHaveAttribute("aria-disabled", "true")
				// The answer waits for the status re-read; the switch keeps its new value meanwhile.
				s.resolve(SavePlanetscaleFeatures, Component.noop)
				s.expect(toggle("Events")).toHaveAttribute("aria-checked", "false")
				s.loaded("status", PS_EVENTS_OFF)
				s.expect(toggle("Events")).toHaveAttribute("aria-checked", "false")
				s.expect(toggle("Branch metrics")).toHaveAttribute("aria-disabled", false)
				s.expect(heading("Webhooks")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// a fresh connect gives the watch a new window; the count it mounted with does not
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* story({ status: { ok: PS_STARTING } })
				s.send(Msg.TickedWatch({ nowMs: INTEGRATIONS_NOW, isFirst: true }))
				s.send(Msg.Connected({ version: 0 }))
				expect(s.model.watchStartedAt).toBe(INTEGRATIONS_NOW)
				s.props((props) => ({ ...props, connectedVersion: 1 }))
				expect(keysOf(s.subscriptions, "planetscale-connected")).toEqual(["planetscale-connected:1"])
				s.send(Msg.Connected({ version: 1 }))
				expect(s.model.watchStartedAt).toBeNull()
				expect(s.model.seenConnects).toBe(1)
			}),
		),
	).resolves.toBeUndefined()
})

describe("PlanetScale card grants", () => {
	it("a member sees both feature switches locked and cannot save a binding", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...LIVE, grants: MEMBER })
					s.expect(toggle("Branch metrics")).toHaveAttribute("aria-disabled", "true")
					s.expect(toggle("Events")).toHaveAttribute("aria-disabled", "true")
					s.expect(button("Edit data")).toBeDisabled()
					const t = yield* story({ ...LIVE, grants: MEMBER })
					t.send(Msg.ClickedEditData())
					t.send(Msg.SubmittedOrganization())
					t.send(Msg.ToggledFeature({ flag: "eventsEnabled" }))
					expect(t.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(LIVE)
					s.expect(toggle("Events")).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("a cleared branch filter is sent empty, so the saved one goes", () => {
	expect(
		selectOrganizationRequest({ organization: "acme", includeBranches: [], excludeBranches: [] }),
	).toEqual({
		organization: "acme",
		include_branches: [],
		exclude_branches: [],
	})
})
