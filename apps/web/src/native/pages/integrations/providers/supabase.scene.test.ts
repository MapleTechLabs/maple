// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Supabase's card in an HtmlScene: project and feature switches, Sync now, the clock, connects and grants.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { ABSENT } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { SetSupabaseSwitch, SupabaseCardMessage as Msg, SyncSupabase } from "./supabase"
import { seededSupabaseCard, supabaseProps } from "./supabase-fixtures"
import {
	STOREFRONT_REF,
	SUPABASE_CONNECTED,
	SUPABASE_NOT_CONFIGURED,
	SUPABASE_REVOKED,
	SUPABASE_ROWS,
	type SupabaseCase,
} from "./supabase-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })
const reread = RetryStatuses.make({ names: ["supabase"] })

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const CONNECTED: SupabaseCase = { status: { ok: SUPABASE_CONNECTED }, metrics: { ok: SUPABASE_ROWS } }

const given = (c: SupabaseCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededSupabaseCard(c), supabaseProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		if (c.metrics !== undefined && "ok" in c.metrics) s.loaded("metrics", c.metrics.ok)
		return s
	})

const story = (c: SupabaseCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededSupabaseCard(c), supabaseProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.metrics !== undefined && "ok" in c.metrics) s.loaded("metrics", c.metrics.ok)
		return s
	})

const keysOf = (subscriptions: ReadonlyArray<string>, name: string) =>
	Arr.filter(subscriptions, Str.startsWith(`${name}:`))

describe("Supabase card", () => {
	it("a project switch writes once and locks the project until its status re-read lands", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CONNECTED)
					s.click(toggle("Collect metrics for storefront")).expectExact(SetSupabaseSwitch)
					expect(argsOf(s)).toEqual([{ ref: STOREFRONT_REF, kind: "metrics", enabled: false }])
					s.expect(toggle("Collect metrics for storefront")).toHaveAttribute(
						"aria-checked",
						"false",
					)
					s.expect(toggle("Collect logs for storefront")).toHaveAttribute("aria-disabled", "true")
					// The answer waits for the status and rows re-read; the project stays locked until then.
					s.resolve(SetSupabaseSwitch, Component.noop)
					s.expect(toggle("Collect logs for storefront")).toHaveAttribute("aria-disabled", "true")
					s.loaded("status", SUPABASE_CONNECTED)
					s.loaded("metrics", SUPABASE_ROWS)
					expect(s.pending).toHaveLength(0)
					s.expect(toggle("Collect logs for storefront")).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed switch write reverts and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CONNECTED)
					s.click(toggle("Collect metrics for storefront")).expectExact(SetSupabaseSwitch)
					s.fail(SetSupabaseSwitch, FAILURE).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't stop collecting metrics",
							description: FAILURE.message,
						}),
					)
					s.resolve(ShowToast, Component.noop)
					s.expect(toggle("Collect metrics for storefront")).toHaveAttribute("aria-checked", "true")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a feature writes every project it can change, and shows Saving meanwhile", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CONNECTED)
					s.click(toggle("Logs, polled"))
					expect(argsOf(s)).toEqual([
						{ ref: STOREFRONT_REF, kind: "logs", enabled: false },
						{ ref: "defghijklmnopqrstuvw", kind: "logs", enabled: false },
					])
					s.expect(text("Saving")).toExist()
					s.expect(toggle("Logs, polled")).toHaveAttribute("aria-disabled", "true")
					s.resolve(SetSupabaseSwitch, Component.noop)
					s.resolve(SetSupabaseSwitch, Component.noop)
					s.loaded("status", SUPABASE_CONNECTED)
					s.loaded("metrics", SUPABASE_ROWS)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Sync now runs once; any finished sync re-reads the status, a failed one says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CONNECTED)
					s.click(button("Sync now")).expectExact(SyncSupabase)
					s.expect(button("Sync now")).toHaveAttribute("aria-busy", "true")
					s.resolve(SyncSupabase, Component.noop).expectExact(reread)
					s.resolve(RetryStatuses, Component.noop)
					s.click(button("Sync now")).expectExact(SyncSupabase)
					s.fail(SyncSupabase, FAILURE).expectExact(
						reread,
						ShowToast.make({
							type: "error",
							title: "Couldn't sync Supabase",
							description: FAILURE.message,
						}),
					)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a fresh connect syncs once; the count it mounted with does not", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					expect(keysOf(s.subscriptions, "supabase-connected")).toEqual(["supabase-connected:0"])
					s.props((props) => ({ ...props, connectedVersion: 1 }))
					expect(keysOf(s.subscriptions, "supabase-connected")).toEqual(["supabase-connected:1"])
					s.send(Msg.Connected({ version: 1 })).expectExact(SyncSupabase)
					s.keepPending(SyncSupabase)
					s.send(Msg.Connected({ version: 1 }))
					expect(s.pending).toHaveLength(1)
					s.resolve(SyncSupabase, Component.noop).expectExact(reread)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("ticks its clock only while connected; a tick moves the rows' window", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					expect(keysOf(s.subscriptions, "supabase-clock")).toEqual(["supabase-clock:true"])
					s.send(Msg.TickedClock({ nowMs: 1 }))
					expect(s.model.clockMs).toBe(1)
					s.loaded("status", ABSENT.supabase)
					expect(keysOf(s.subscriptions, "supabase-clock")).toEqual(["supabase-clock:false"])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("not connected links back to the connect flow; unconfigured says so; a failed read offers Try again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: ABSENT.supabase } })
					s.expect(HtmlLocator.role("link", { name: "Reconnect" })).toHaveAttribute(
						"href",
						"/sources/new?integration=supabase",
					)
					const t = yield* given({ status: { ok: SUPABASE_NOT_CONFIGURED } })
					t.expect(HtmlLocator.role("link", { name: "Reconnect" })).toBeAbsent()
					const u = yield* given({ status: { failed: FAILURE } })
					u.click(button("Try again")).emitted(
						ProviderCardEvents.ClickedRetryStatus({ name: "supabase" }),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a revoked grant offers Reconnect in place of Sync now; Disconnect asks the page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						status: { ok: SUPABASE_REVOKED },
						metrics: { ok: SUPABASE_ROWS },
					})
					s.expect(button("Sync now")).toBeAbsent()
					s.click(button("Reconnect")).emitted(ProviderCardEvents.ClickedConnect())
					s.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Supabase card grants", () => {
	it("a member sees every feature switch locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...CONNECTED, grants: MEMBER })
					s.expect(toggle("Metrics and Postgres health")).toHaveAttribute("aria-disabled", "true")
					s.expect(toggle("Logs, polled")).toHaveAttribute("aria-disabled", "true")
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CONNECTED)
					s.expect(toggle("Logs, polled")).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
