// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Railway's card in an HtmlScene: the token form, Sync now, the settle poll and what it asks the page.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE, RAILWAY_CONNECTED } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { ABSENT } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { ConnectRailway, RailwayCardMessage as Msg, SyncRailway } from "./railway"
import { railwayProps, seededRailwayCard } from "./railway-fixtures"
import { RAILWAY_AUTH_FAILED, RAILWAY_ENVIRONMENTS, type RailwayCase } from "./railway-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const reread = RetryStatuses.make({ names: ["railway"] })

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const given = (c: RailwayCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededRailwayCard(c), railwayProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		return s
	})

const story = (c: RailwayCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededRailwayCard(c), railwayProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

const settleKeys = (subscriptions: ReadonlyArray<string>) =>
	Arr.filter(subscriptions, Str.startsWith("railway-settle:"))

describe("Railway card", () => {
	it("a short token is never sent; a valid one is sent once, trimmed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: RAILWAY_CONNECTED }, isRotating: true })
					s.send(Msg.ChangedToken({ value: "abc" }))
					s.send(Msg.SubmittedToken())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ChangedToken({ value: " rw_token_0001 " }))
					s.send(Msg.SubmittedToken()).expectExact(ConnectRailway)
					expect(argsOf(s)).toEqual([{ token: "rw_token_0001", mode: "rotate" }])
					s.keepPending(ConnectRailway)
					// A second submit while the first is out sends nothing more.
					s.send(Msg.SubmittedToken())
					expect(s.pending).toHaveLength(1)
					s.resolve(ConnectRailway, { _tag: "Refused", error: "Railway rejected the token." })
					expect(s.model.connect.error).toBe("Railway rejected the token.")
					expect(s.model.connect.isSubmitting).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a success toasts, clears and closes the form, and re-reads the status", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: RAILWAY_CONNECTED }, isRotating: true })
					s.send(Msg.ChangedToken({ value: "rw_token_0001" }))
					s.send(Msg.SubmittedToken()).expectExact(ConnectRailway)
					s.resolve(ConnectRailway, {
						_tag: "Connected",
						title: "Railway token updated",
						description: "d",
					}).expectExact(
						ShowToast.make({ type: "success", title: "Railway token updated", description: "d" }),
						reread,
					)
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					expect(s.model.connect.token.value).toBe("")
					expect(s.model.isRotating).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Update credential opens the form, Cancel closes it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: RAILWAY_CONNECTED } })
					s.click(button("Update credential"))
					s.expect(button("Update token")).toHaveAttribute("disabled")
					s.click(button("Cancel"))
					s.expect(button("Update token")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a rejected saved token shows the form with no Cancel", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: RAILWAY_AUTH_FAILED } })
					s.expect(text("Token rejected")).toExist()
					s.expect(button("Cancel")).toBeAbsent()
					s.expect(button("Update token")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Sync now runs once; a finished sync re-reads the status, a failed one says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: RAILWAY_CONNECTED } })
					s.click(button("Sync now")).expectExact(SyncRailway)
					s.expect(button("Sync now")).toHaveAttribute("aria-busy", "true")
					s.resolve(SyncRailway, Component.noop).expectExact(reread)
					s.resolve(RetryStatuses, Component.noop)
					s.click(button("Sync now")).expectExact(SyncRailway)
					s.fail(SyncRailway, FAILURE).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't sync Railway",
							description: FAILURE.message,
						}),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("re-reads every 15 s only while environments wait for a first sync", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: RAILWAY_ENVIRONMENTS } })
					expect(settleKeys(s.subscriptions)).toEqual(["railway-settle:true"])
					s.loaded("status", RAILWAY_CONNECTED)
					expect(settleKeys(s.subscriptions)).toEqual(["railway-settle:false"])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("not connected links back to the connect flow; a failed read offers Try again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: ABSENT.railway } })
					s.expect(text("Railway is not connected.")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Reconnect" })).toHaveAttribute(
						"href",
						"/sources/new?integration=railway",
					)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { failed: FAILURE } })
					s.click(button("Try again")).emitted(
						ProviderCardEvents.ClickedRetryStatus({ name: "railway" }),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Disconnect asks the page for its dialog", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: RAILWAY_CONNECTED } })
					s.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
				}),
			),
		).resolves.toBeUndefined()
	})
})
