// What `/infra/cloudflare` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { CloudflareConnectedAccountStatus } from "@maple/domain/http"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { MAKI_WORKERS, MAKI_ZONES } from "../../../lab/cloudflare-fixture"
import { Navigate } from "../../../app-requests"
import { RefreshCloudflareIngest, RefreshCloudflareInfra } from "../../../queries/cloudflare-infra"
import { cloudflareAccounts } from "../model/cloudflare/accounts"
import { CloudflareListPageNoDeps } from "./CloudflareListPage"
import { CloudflareListMessage as Msg, type CloudflareSearch, CompleteCloudflareReloadSpin } from "./def"
import { listDataOf, listScopeOf } from "./derive"
import { FAILURE, NOW, status } from "./fixture-data"
import { cloudflareFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-14 00:00:00", endTime: "2026-10-14 12:00:00" }
const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

const entered = (search: CloudflareSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(CloudflareListPageNoDeps, cloudflareFixtureProps("org_acme", search))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.keepPending("usage")
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Pick<Steps, "queryInfo">, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** The pending navigation, resolved: its URL and whether it replaces. */
const navigatedTo = (s: Steps) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args && "isReplace" in args
		? { url: String(args.url), isReplace: args.isReplace === true }
		: undefined
}

const keepData = (s: Steps) =>
	s.keepPending("zones").keepPending("timeseries").keepPending("workers").keepPending("platform")

describe("cloudflare list", () => {
	it("a connected, analytics-capable status loads the lists; one without the scopes reads nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.isUndefined(argsOf(s, "zones"))
					s.loaded("status", status())
					assert.deepInclude(argsOf(s, "zones"), WINDOW)
					assert.isDefined(argsOf(s, "timeseries"))
					assert.isDefined(argsOf(s, "workers"))
					assert.isDefined(argsOf(s, "platform"))
					keepData(s)
					const scoped = yield* entered()
					scoped.loaded("status", status({ analyticsCapable: false }))
					assert.isUndefined(argsOf(scoped, "zones"))
				}),
			),
		).resolves.toBeUndefined()

		// list state is patched into the URL in place
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ q: "acme", scope: "serving5xx" })
					s.keepPending("status")
					s.send(Msg.ClickedView({ view: "workers" })).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(s), {
						url: "/infra/cloudflare?view=workers",
						isReplace: true,
					})
					const plain = yield* entered()
					plain.keepPending("status")
					plain.send(Msg.ToggledPreviews()).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(plain), {
						url: "/infra/cloudflare?previews=true",
						isReplace: true,
					})
				}),
			),
		).resolves.toBeUndefined()

		// the account menu scopes to one account, and All accounts clears it
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ account: "acc_b", scope: "erroring" })
					s.keepPending("status")
					s.send(Msg.ClickedAccount({ accountId: undefined })).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(s), { url: "/infra/cloudflare", isReplace: true })
					s.send(Msg.ClickedManageAccounts()).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s)?.url, "/sources/new?integration=cloudflare")
				}),
			),
		).resolves.toBeUndefined()

		// the account chip opens the menu over two or more accounts
		await expect(
			run(
				Effect.gen(function* () {
					const multi = status({ accounts: Arr.take(cloudflareStatusAccounts, 2) })
					const s = yield* HtmlScene.make(
						CloudflareListPageNoDeps,
						cloudflareFixtureProps("org_acme", {}),
					)
					s.loaded("chartRuntime", {})
					s.loaded("themeColors", {})
					s.loaded("window", WINDOW_ANSWER)
					s.keepPending("usage")
					s.loaded("status", multi)
					s.loaded("zones", MAKI_ZONES)
					s.loaded("timeseries", [])
					s.loaded("workers", MAKI_WORKERS)
					s.loaded("platform", { queues: [], durableObjects: [] })
					s.expect(HtmlLocator.role("button", { name: /All 2/ })).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: /^Maple Production/ })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined()

		// a multi-account grant filters by account and falls back to the first view with rows
		const accounts = cloudflareAccounts(
			[account("acc_a", "Acme", ["acme.test"]), account("acc_b", "Beta", ["beta.test"])],
			NOW,
		)
		const data = listDataOf({
			zones: [{ ...MAKI_ZONES[0]!, serviceName: "cloudflare/acme.test", zoneName: "acme.test" }],
			timeseries: null,
			workers: [{ ...MAKI_WORKERS[0]!, accountId: "acc_b" }],
			platform: { queues: [], durableObjects: [] },
		})
		const scope = listScopeOf({ account: "acc_b" }, data, accounts)
		expect.soft(scope.counts).toEqual({ zones: 0, workers: 1, queues: 0 })
		expect.soft(scope.view).toBe("workers")
		expect.soft(scope.showAccountColumn).toBe(false)
	})

	it("a fresh connection with no zones listed yet is discovering, and the poll reads the status again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						CloudflareListPageNoDeps,
						cloudflareFixtureProps("org_acme", {}),
					)
					s.loaded("chartRuntime", {})
					s.loaded("themeColors", {})
					s.loaded("window", WINDOW_ANSWER)
					s.keepPending("usage")
					s.loaded("status", status({ zones: [], accounts: [], connectedAt: NOW }))
					s.loaded("zones", [])
					s.loaded("timeseries", [])
					s.loaded("workers", [])
					s.loaded("platform", { queues: [], durableObjects: [] })
					s.expect(Locator.text("Finding your zones and Workers")).toHaveCount(1)
					const story = yield* entered()
					story.loaded("status", status({ zones: [], accounts: [], connectedAt: NOW }))
					keepData(story)
					story
						.send(Msg.TickedIngestPoll())
						.expectHas(RefreshCloudflareIngest)
						.resolve(RefreshCloudflareIngest, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// Reload re-reads every Cloudflare read and spins
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("status", status())
					keepData(s)
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshCloudflareInfra).resolve(RefreshCloudflareInfra, Component.noop)
					s.resolve(CompleteCloudflareReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined()
	})

	const drawn = (search: CloudflareSearch) =>
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(
				CloudflareListPageNoDeps,
				cloudflareFixtureProps("org_acme", search),
			)
			s.loaded("chartRuntime", {})
			s.loaded("themeColors", {})
			s.loaded("window", WINDOW_ANSWER)
			s.keepPending("usage")
			s.loaded("status", status({ accounts: cloudflareStatusAccounts }))
			s.loaded("timeseries", [])
			s.loaded("workers", MAKI_WORKERS)
			s.loaded("platform", { queues: [], durableObjects: [] })
			return s
		})

	it("a zone opens on the list's own window", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ timePreset: "7d" })
					s.loaded("zones", MAKI_ZONES)
					s.expect(HtmlLocator.role("link", { name: /maple\.dev/ })).toHaveAttribute(
						"href",
						/timePreset=7d/,
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed zones read says so and can be tried again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ view: "zones" })
					s.loadFailed("zones", FAILURE)
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectHas(
						RefreshCloudflareInfra,
					)
					s.resolve(RefreshCloudflareInfra, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

const account = (accountId: string, accountName: string, zones: ReadonlyArray<string>) =>
	new CloudflareConnectedAccountStatus({
		accountId,
		accountName,
		connectedByUserId: null,
		scope: "analytics:read",
		analyticsCapable: true,
		revoked: false,
		zones: Arr.map(zones, (name) => ({
			id: name,
			name,
			enabled: true,
			lastSyncedAt: NOW - 60_000,
			lastError: null,
			watermarkAt: NOW - 60_000,
		})),
		workers: null,
	})

const cloudflareStatusAccounts = [
	account("acct-maple", "Maple Production", ["maple.dev"]),
	account("acct-hazel", "Hazel", ["hazelapp.dev"]),
]
