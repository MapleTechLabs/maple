// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connected Vercel card: what it shows, the issue fixes, disconnect, the settle re-reads, the
// header's Sync now, and who may use any of it.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { VercelSettingsRequest } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { VercelCardMessage as Msg } from "./vercel"
import { seededVercelCard, vercelHeaderHost, vercelProps } from "./vercel-fixtures"
import { SyncVercel, VercelSyncDef, vercelSyncImpl } from "./vercel-header"
import { SaveVercelSettings } from "./vercel-model"
import {
	type VercelCase,
	VERCEL_CONNECTED,
	VERCEL_FIRST_SYNC,
	VERCEL_ISSUES,
	VERCEL_REJECTED,
	VERCEL_SOME,
	vercelStatus,
} from "./vercel-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
const row = (name: RegExp, inner: string) => Locator.inside(HtmlLocator.role("row", { name }), text(inner))

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const story = (c: VercelCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededVercelCard(c), vercelProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

const given = (c: VercelCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededVercelCard(c), vercelProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		return s
	})

const ok = (status: NonNullable<VercelCase["status"]>): VercelCase => ({ status })

/** One drain deleted on Vercel: one alert, one Re-apply. */
const VERCEL_DELETED = vercelStatus({
	drains: {
		logs: { id: "drn_logs", status: "missing", lastError: null },
		traces: { id: "drn_traces", status: "enabled", lastError: null },
		aiGateway: { id: "drn_ai", status: "enabled", lastError: null },
		speedInsights: null,
		webAnalytics: null,
		auditLog: null,
	},
})

describe("Vercel card: connected", () => {
	it("a connected team reads only its status and shows what each drain sends", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ok({ ok: VERCEL_CONNECTED }))
					expect(s.pending).toHaveLength(0)
					s.expect(text("What Maple receives")).toExist()
					s.expect(row(/Logs/, "live")).toExist()
					s.expect(row(/Speed Insights/, "off")).toExist()
					s.expect(link("web")).toHaveAttribute("href", "/infra/vercel/prj_web")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an errored drain shows Vercel's error in its row", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ok({ ok: VERCEL_ISSUES }))
					s.expect(row(/Logs/, "errored: 401 Unauthorized from the ingest endpoint")).toExist()
					s.expect(row(/Traces/, "disabled on Vercel")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Configure and Edit scope open the settings dialog", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ok({ ok: VERCEL_CONNECTED }))
					s.click(button("Edit scope"))
					s.expect(text("Configure Acme")).toExist()
					const t = yield* given(ok({ ok: VERCEL_CONNECTED }))
					t.click(button("Configure"))
					t.expect(text("Configure Acme")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("projects outside a picked scope read as not forwarded and do not link", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ok({ ok: VERCEL_SOME }))
					s.expect(text("Selected · 2 of 4")).toExist()
					s.expect(link("web")).toExist()
					s.expect(link("docs")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a broken drain offers a re-apply, which sends an empty settings save once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ok({ ok: VERCEL_DELETED }))
					s.expect(text("The logs drain was deleted on Vercel")).toExist()
					s.click(button("Re-apply drains")).expectExact(SaveVercelSettings)
					expect(argsOf(s)).toStrictEqual([{ request: new VercelSettingsRequest({}) }])
					s.fail(SaveVercelSettings, "Vercel answered 500")
					s.resolve(ShowToast, Component.noop)
					const t = yield* story(ok({ ok: VERCEL_DELETED }))
					t.send(Msg.ClickedReapply()).expectExact(SaveVercelSettings)
					t.keepPending(SaveVercelSettings)
					t.send(Msg.ClickedReapply())
					expect(t.pending).toHaveLength(1)
					t.resolve(SaveVercelSettings, Component.noop)
					expect(argsOf(t)).toEqual([
						{ type: "success", title: "Drains re-applied on Vercel", description: "" },
						{ names: ["vercel"] },
					])
					t.resolve(ShowToast, Component.noop)
					t.resolve(RetryStatuses, Component.noop)
					t.send(Msg.ClickedReapply())
					t.fail(SaveVercelSettings, "Vercel answered 500")
					expect(argsOf(t)).toEqual([
						{
							type: "error",
							title: "Couldn't re-apply the drains",
							description: "Vercel answered 500",
						},
					])
					t.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a rejected token asks for a new one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ok({ ok: VERCEL_REJECTED }))
					s.expect(text("Vercel rejected the saved token")).toExist()
					s.click(button("Paste a new token"))
					s.expect(text("New token for Acme")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the disconnect confirmation names only the drains Maple installed, and answers through the page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: VERCEL_CONNECTED }, dialog: "open" })
					const dialog = HtmlLocator.role("alertdialog")
					s.expect(Locator.inside(dialog, text("Maple logs"))).toExist()
					s.expect(Locator.inside(dialog, text("Maple AI Gateway"))).toExist()
					s.expect(Locator.inside(dialog, text("Maple Speed Insights"))).toBeAbsent()
					s.click(Locator.inside(dialog, button("Disconnect"))).emitted(
						ProviderCardEvents.ConfirmedDisconnect(),
					)
					const t = yield* given(ok({ ok: VERCEL_CONNECTED }))
					t.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed status read retries through the page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(seededVercelCard({}), vercelProps({}))
					s.loadFailed("status", FAILURE)
					s.click(button("Try again")).emitted(
						ProviderCardEvents.ClickedRetryStatus({ name: "vercel" }),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("re-reads the status every 15 s only while a fresh connection settles", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const settling = yield* story(ok({ ok: VERCEL_FIRST_SYNC }))
					expect(Arr.filter(settling.subscriptions, Str.startsWith("vercel-settle:"))).toEqual([
						"vercel-settle:true",
					])
					settling
						.send(Msg.TickedSettle({ nowMs: INTEGRATIONS_NOW + 15_000 }))
						.expectExact(RetryStatuses)
					expect(settling.model.clockMs).toBe(INTEGRATIONS_NOW + 15_000)
					settling.resolve(RetryStatuses, Component.noop)
					// Ten minutes after connecting, the window ends.
					settling.send(Msg.TickedSettle({ nowMs: INTEGRATIONS_NOW + 600_000 }))
					settling.resolve(RetryStatuses, Component.noop)
					expect(Arr.filter(settling.subscriptions, Str.startsWith("vercel-settle:"))).toEqual([
						"vercel-settle:false",
					])
					const synced = yield* story(ok({ ok: VERCEL_CONNECTED }))
					expect(Arr.filter(synced.subscriptions, Str.startsWith("vercel-settle:"))).toEqual([
						"vercel-settle:false",
					])
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Vercel header: Sync now", () => {
	const sync = (grants?: ReadonlyArray<Policy.Permission>) =>
		Story.make(VercelSyncDef.make(vercelSyncImpl), { grants: grants ?? ["integrations:manage"] })

	it("syncs once, then re-reads the status; a failure toasts", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* sync()
					s.send({ _tag: "ClickedSync" }).expectExact(SyncVercel)
					s.keepPending(SyncVercel)
					s.send({ _tag: "ClickedSync" })
					expect(s.pending).toHaveLength(1)
					s.resolve(SyncVercel, Component.noop)
					expect(argsOf(s)).toEqual([{ names: ["vercel"] }])
					s.resolve(RetryStatuses, Component.noop)
					s.send({ _tag: "ClickedSync" })
					s.fail(SyncVercel, FAILURE)
					expect(argsOf(s)).toEqual([
						{ type: "error", title: "Couldn't sync Vercel", description: FAILURE.message },
					])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("draws the dashboard link beside it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(vercelHeaderHost({ status: VERCEL_CONNECTED }), {})
					s.expect(link(/Open Vercel dashboard/)).toHaveAttribute("href", "/infra/vercel")
					s.expect(text("Connected")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Vercel card grants", () => {
	it("a member sees every control locked and can open, re-apply or sync nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given({ status: { ok: VERCEL_DELETED }, grants: MEMBER })
					view.expect(button("Configure")).toHaveAttribute("disabled")
					view.expect(button("Re-apply drains")).toHaveAttribute("disabled")
					view.expect(button("Disconnect")).toHaveAttribute("disabled")
					const s = yield* story({ status: { ok: VERCEL_ISSUES }, grants: MEMBER })
					s.send(Msg.ClickedConfigure({ target: "configure" }))
					s.send(Msg.ClickedReapply())
					expect(s.model.configure).toBeNull()
					expect(s.pending).toHaveLength(0)
					const header = yield* Story.make(VercelSyncDef.make(vercelSyncImpl), { grants: MEMBER })
					header.send({ _tag: "ClickedSync" })
					expect(header.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("integrations:manage alone unlocks them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						status: { ok: VERCEL_DELETED },
						grants: ["integrations:manage"],
					})
					s.expect(button("Configure")).toHaveAttribute("disabled", false)
					s.expect(button("Re-apply drains")).toHaveAttribute("disabled", false)
					s.click(button("Configure"))
					s.expect(text("Configure Acme")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
