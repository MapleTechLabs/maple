// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Search Console's card: its connect, Google's property list, the picker and its save, and who may use them.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { SearchConsoleIntegrationStatus } from "@maple/domain/http"
import { Array as Arr, String as Str, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { ABSENT } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { PrimeSearchConsole, SaveSearchConsoleSites, SearchConsoleCardMessage as Msg } from "./search-console"
import { searchConsoleProps, seededSearchConsoleCard } from "./search-console-fixtures"
import {
	GSC_CONNECTED,
	GSC_FAILING,
	GSC_NOT_CONFIGURED,
	GSC_SITES,
	type SearchConsoleCase,
} from "./search-console-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const checkbox = (name: string) => HtmlLocator.role("checkbox", { name })

type S = { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> }
const sitesArgs = (s: S) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (entry) => entry.name === "sites"))?.args

const scene = (c: SearchConsoleCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededSearchConsoleCard(c), searchConsoleProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.sites !== undefined && "ok" in c.sites) s.loaded("sites", c.sites.ok)
		else if (sitesArgs(s) !== undefined) s.keepPending("sites")
		return s
	})

const story = (c: SearchConsoleCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededSearchConsoleCard(c), searchConsoleProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.sites !== undefined && "ok" in c.sites) s.loaded("sites", c.sites.ok)
		else if (sitesArgs(s) !== undefined) s.keepPending("sites")
		return s
	})

/** Another Google account on the same org. */
const OTHER_ACCOUNT = Schema.decodeSync(SearchConsoleIntegrationStatus)({
	...Schema.encodeSync(SearchConsoleIntegrationStatus)(GSC_CONNECTED),
	accountEmail: "web@acme.dev",
	sites: [],
})

describe("Search Console card", () => {
	it("an unconnected org gets the connect button and no property read", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: ABSENT.searchConsole } })
					expect(sitesArgs(s)).toBeUndefined()
					s.click(button(/Connect Google/)).emitted(ProviderCardEvents.ClickedConnect())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the card stays connecting while the page's popup attempt is out", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: ABSENT.searchConsole }, isConnecting: true })
					s.expect(
						text("Finish signing in with Google in the popup. Your properties will appear here."),
					).toExist()
					s.expect(button("Connecting to Google")).toHaveAttribute("aria-busy", "true")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a deployment without the OAuth client says so and cannot connect", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: GSC_NOT_CONFIGURED } })
					s.expect(
						text("Google Search Console is not configured for this Maple deployment."),
					).toExist()
					s.expect(button(/Connect Google/)).toHaveAttribute("disabled")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a connected org reads its properties under its grant and lists them with their saved choice", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES } })
					expect(sitesArgs(s)).toEqual({
						orgId: "org_parity",
						grant: "seo@acme.dev|live",
						connects: 0,
					})
					expect(s.get(checkbox("https://acme.dev/")).props?.["checked"]).toBe(true)
					expect(s.get(checkbox("https://blog.acme.dev/")).props?.["checked"]).toBe(false)
					s.expect(checkbox("acme.io (domain)")).toHaveAttribute("disabled")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("saving sends the toggled selection once, then toasts, primes and re-reads the status", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES } })
					s.send(Msg.ToggledSite({ siteUrl: "https://blog.acme.dev/" }))
					s.send(Msg.ClickedSave()).expectExact(SaveSearchConsoleSites)
					// The lost property drops out of the save.
					expect(s.pending[0]?.command.args).toEqual({
						siteUrls: ["https://acme.dev/", "https://blog.acme.dev/"],
					})
					s.keepPending(SaveSearchConsoleSites)
					s.send(Msg.ClickedSave())
					expect(s.pending).toHaveLength(1)
					// The save answers once the status re-read it invalidates has landed.
					s.resolve(SaveSearchConsoleSites, undefined)
					s.loaded("status", GSC_CONNECTED)
					expect(s.model).toMatchObject({ isSaving: false, draft: null })
					expect(Arr.map(s.pending, (pending) => pending.command.name)).toEqual([
						ShowToast.key,
						PrimeSearchConsole.key,
					])
					s.resolve(ShowToast, Component.noop)
					// The first import's end re-reads the status, so the rows show what it imported.
					s.resolve(PrimeSearchConsole, undefined)
					expect(s.pending[0]?.command.args).toEqual({ names: ["searchConsole"] })
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save keeps the draft for a retry and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						status: { ok: GSC_CONNECTED },
						sites: { ok: GSC_SITES },
						draft: "dirty",
					})
					s.send(Msg.ClickedSave()).expectExact(SaveSearchConsoleSites)
					s.fail(SaveSearchConsoleSites, FAILURE)
					expect(s.model.draft).toEqual(["https://acme.dev/", "https://blog.acme.dev/"])
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't save Search Console properties",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a saved property the account lost is named, and a save stops importing it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES } })
					s.expect(
						text(
							"No longer available to this Google account, so saving stops importing https://gone.acme.dev/.",
						),
					).toExist()
					s.expect(button("Save properties")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("another Google account's list is read under its own grant, and an earlier draft does not carry over", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						status: { ok: GSC_CONNECTED },
						sites: { ok: GSC_SITES },
						draft: "dirty",
					})
					s.loaded("status", OTHER_ACCOUNT)
					expect(sitesArgs(s)).toMatchObject({ grant: "web@acme.dev|live" })
					s.keepPending("sites")
					s.send(Msg.ClickedSave()).expectExact(SaveSearchConsoleSites)
					expect(s.pending[0]?.command.args).toEqual({ siteUrls: [] })
					s.fail(SaveSearchConsoleSites, FAILURE)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a reconnect as the same Google account reads its properties again and primes an import", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: GSC_CONNECTED }, sites: { ok: GSC_SITES } })
					s.props((props) => ({ ...props, connectedVersion: 1 }))
					expect(sitesArgs(s)).toMatchObject({ grant: "seo@acme.dev|live", connects: 1 })
					s.keepPending("sites")
					// The kept properties import now, so they drop the old grant's error before the cron tick.
					expect(
						Arr.filter(s.subscriptions, (key) =>
							Str.startsWith("search-console-connected:")(key),
						),
					).toEqual(["search-console-connected:1"])
					s.send(Msg.Connected({ version: 1 })).expectExact(PrimeSearchConsole)
					s.resolve(PrimeSearchConsole, undefined)
					expect(s.pending[0]?.command.args).toEqual({ names: ["searchConsole"] })
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a property whose import fails shows Google's error on its row", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: GSC_FAILING }, sites: { ok: GSC_SITES } })
					s.expect(text("Import failing: Google answered 403")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Search Console card grants", () => {
	it("a viewer who cannot manage sees what is imported, and Google's list is not read for them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene({ status: { ok: GSC_CONNECTED }, grants: MEMBER })
					expect(sitesArgs(s)).toBeUndefined()
					s.expect(checkbox("https://acme.dev/")).toHaveAttribute("disabled")
					s.expect(button("Save properties")).toHaveAttribute("disabled")
					s.expect(button("Disconnect")).toHaveAttribute("disabled")
				}),
			),
		).resolves.toBeUndefined()
	})
})
