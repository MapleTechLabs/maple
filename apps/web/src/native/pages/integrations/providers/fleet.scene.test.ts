// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Fleet's card: its form, what a connection shows, and who may change it.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { ABSENT } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { ConnectFleet, FleetCardMessage as Msg } from "./fleet"
import { fleetProps, seededFleetCard } from "./fleet-fixtures"
import { FLEET_ADMIN_ROLE, FLEET_AUTH_FAILED, FLEET_CONNECTED, type FleetCase } from "./fleet-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const textbox = (name: string) => HtmlLocator.role("textbox", { name })

const scene = (c: FleetCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededFleetCard(c), fleetProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

const story = (c: FleetCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededFleetCard(c), fleetProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

describe("Fleet card", () => {
	it("not connected offers the form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: ABSENT.fleet } })
					s.expect(text("Connect Fleet")).toExist()
					s.expect(textbox("Fleet URL")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("connecting sends the trimmed URL and token once, then toasts and re-reads the status", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: ABSENT.fleet } })
					s.send(Msg.ChangedUrl({ value: " https://fleet.acme.dev " }))
					s.send(Msg.ChangedToken({ value: "fleet_token_0001" }))
					s.send(Msg.SubmittedConnect()).expectExact(ConnectFleet)
					expect(s.pending[0]?.command.args).toEqual({
						url: "https://fleet.acme.dev",
						token: "fleet_token_0001",
					})
					expect(s.model.form.isSubmitting).toBe(true)
					s.keepPending(ConnectFleet)
					// A second submit while the first is out sends nothing more.
					s.send(Msg.SubmittedConnect())
					expect(s.pending).toHaveLength(1)
					s.resolve(ConnectFleet, { _tag: "Connected", name: "Acme" })
					expect(s.model.form.token.value).toBe("")
					expect(s.pending[0]?.command.args).toEqual({
						type: "success",
						title: "Fleet connected",
						description: "Admin activity from Acme will show in the audit log.",
					})
					expect(s.pending[1]?.command.args).toEqual({ names: ["fleet"] })
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an incomplete form is never sent", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: ABSENT.fleet } })
					s.send(Msg.ChangedUrl({ value: "https://fleet.acme.dev" }))
					s.send(Msg.SubmittedConnect()).expectNone()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the server's validation message shows under the form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: ABSENT.fleet }, typed: "both", submit: "failed" })
					s.expect(HtmlLocator.role("alert")).toHaveText("Fleet rejected that token.")
					s.expect(button("Connect")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("connected shows the server, its user and sync state, and links to where its data shows", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: FLEET_CONNECTED } })
					s.expect(text("Acme")).toExist()
					s.expect(text("4.62.1")).toExist()
					s.expect(text("Premium")).toExist()
					s.expect(button("Update token")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Security, Devices" })).toHaveAttribute(
						"href",
						"/security/devices",
					)
					s.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an admin token gets the Observer note", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: FLEET_ADMIN_ROLE } })
					s.expect(
						text(
							"This token's user has the admin role. Maple only reads, so an API-only user with the Observer role is enough.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a rejected token shows the form on the saved URL, and its submit is a replace", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: FLEET_AUTH_FAILED } })
					s.expect(button("Update token")).toExist()
					s.expect(textbox("Fleet URL")).toExist()
					s.expect(button("Disconnect")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: FLEET_AUTH_FAILED } })
					s.send(Msg.ChangedToken({ value: "fleet_token_0002" }))
					s.send(Msg.SubmittedConnect()).expectExact(ConnectFleet)
					expect(s.pending[0]?.command.args).toEqual({
						url: "https://fleet.acme.dev",
						token: "fleet_token_0002",
					})
					s.resolve(ConnectFleet, { _tag: "Connected", name: "Acme" })
					expect(s.pending[0]?.command.args).toMatchObject({ title: "Fleet token updated" })
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Update token opens the form on the saved URL; Cancel closes it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: FLEET_CONNECTED } })
					s.send(Msg.ClickedReplaceToken())
					expect(s.model).toMatchObject({
						isReplacing: true,
						form: { url: { value: "https://fleet.acme.dev" } },
					})
					s.send(Msg.ClickedReplaceCancel())
					expect(s.model).toMatchObject({ isReplacing: false, form: { url: { value: "" } } })
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Fleet card grants", () => {
	it("a member sees the status but no form or buttons, and cannot send one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: FLEET_CONNECTED }, grants: MEMBER })
					s.expect(text("Acme")).toExist()
					s.expect(button("Disconnect")).toBeAbsent()
					s.expect(button("Update token")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: ABSENT.fleet }, grants: MEMBER })
					s.expect(textbox("Fleet URL")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: ABSENT.fleet }, grants: MEMBER, typed: "both" })
					s.send(Msg.SubmittedConnect()).expectNone()
				}),
			),
		).resolves.toBeUndefined()
	})
})
