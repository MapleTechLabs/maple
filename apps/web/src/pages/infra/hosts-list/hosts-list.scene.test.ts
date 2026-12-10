// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/hosts` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { host, INGEST_KEY, NOW, type HostRow, type HostsSearch, WINDOW } from "./fixture-data"
import { hostsFixtureProps } from "./fixtures"
import { CompleteHostsReloadSpin, HostsListMessage, HostsListPageNoDeps } from "./HostsListPage"
import { InstallModal, InstallModalEvents } from "../kit/InstallModal"
import { toLoadFailure } from "@maple/views/data/load-failure"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page on `search` with its window and the install key answered, and `hosts` listed. */
const drawn = (hosts: ReadonlyArray<HostRow>, search: HostsSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(HostsListPageNoDeps, hostsFixtureProps("org_acme", search))
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		s.loaded("hosts", hosts)
		return s
	})

/** The page's Model steps on the same answers. */
const listed = (hosts: ReadonlyArray<HostRow>, search: HostsSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(HostsListPageNoDeps, hostsFixtureProps("org_acme", search))
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		s.loaded("hosts", hosts)
		return s
	})

/** The pending navigation's URL, resolved. */
const navigatedTo = (s: Effect.Success<ReturnType<typeof drawn>>): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("hosts list", () => {
	it("renders loaded hosts busiest first, and a scope cell writes the scope to the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([host("quiet", 0.1), host("busy", 0.7)])
					s.expect(Locator.text("2 hosts", { exact: true })).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: "Add host" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /busy/ })).toHaveAttribute(
						"href",
						"/infra/hosts/busy?timePreset=12h",
					)
					s.click(HtmlLocator.role("button", { name: /Elevated/ })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/hosts?scope=elevated")
				}),
			),
		).resolves.toBeUndefined())

	it("shows the setup state for an empty org, with Add host only there", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([])
					s.expect(Locator.text("No hosts reporting yet")).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: "Add host" })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("toggles an OS facet option into the URL and narrows the table to matching hosts", () =>
		expect(
			run(
				Effect.gen(function* () {
					const hosts = [
						host("linux-api", 0.5, { osType: " linux ", hostArch: "amd64", cloudProvider: "aws" }),
						host("mac-build", 0.2, { osType: "darwin", hostArch: "arm64", cloudProvider: "gcp" }),
					]
					const s = yield* drawn(hosts)
					s.click(HtmlLocator.role("checkbox", { name: "linux" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/hosts?osTypes=%5B%22linux%22%5D")

					const filtered = yield* drawn(hosts, { osTypes: ["linux"] })
					filtered.expect(Locator.text("1 of 2 hosts", { exact: true })).toHaveCount(1)
					filtered.expect(HtmlLocator.role("link", { name: /linux-api/ })).toHaveCount(1)
					filtered.expect(HtmlLocator.role("link", { name: /mac-build/ })).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("shows the filtered state for a search with no match, and Clear leaves the search", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([host("busy", 0.7)], { q: "nope", scope: "elevated" })
					s.expect(Locator.text("No hosts match")).toHaveCount(1)
					s.click(HtmlLocator.role("button", { name: "Clear" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/hosts")
				}),
			),
		).resolves.toBeUndefined())

	it("sorts by name ascending from a column head, then flips", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([host("b-host", 0.1), host("a-host", 0.2)])
					s.send(HostsListMessage.ClickedSort({ key: "hostName" }))
					assert.deepStrictEqual(s.model.sort, { key: "hostName", dir: "asc" })
					s.send(HostsListMessage.ClickedSort({ key: "hostName" }))
					assert.strictEqual(s.model.sort.dir, "desc")
				}),
			),
		).resolves.toBeUndefined())

	it("opens the install modal from Add host, and closes it when the modal asks", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([host("busy", 0.7)])
					s.send(HostsListMessage.ClickedOpenInstall())
					assert.isTrue(s.model.isInstallOpen)
					s.send(HostsListMessage.ClosedInstall())
					assert.isFalse(s.model.isInstallOpen)
				}),
			),
		).resolves.toBeUndefined())

	it("reloads: the window re-reads, every infra read is invalidated, and the spin ends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([host("busy", 0.7)])
					s.send(HostsListMessage.ClickedReload())
					assert.strictEqual(s.model.refreshVersion, 1)
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteHostsReloadSpin, HostsListMessage.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())
})

const MODAL_PROPS = { id: "infra-hosts-install", orgId: "org_acme", defaultTab: "hosts", open: true } as const

describe("install modal", () => {
	it("masks the key until revealed and keeps the host tab", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(InstallModal, MODAL_PROPS)
					s.loaded("key", INGEST_KEY)
					s.expect(Locator.text("Install a collector")).toHaveCount(1)
					s.expect(HtmlLocator.role("tab", { name: /Host/ })).toHaveAttribute(
						"aria-selected",
						"true",
					)
					s.expect(Locator.text(INGEST_KEY)).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("reveals the key, and closing asks the page and starts over", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(InstallModal, MODAL_PROPS)
					s.loaded("key", INGEST_KEY)
					s.send({ _tag: "ClickedToggleReveal" })
					assert.isTrue(s.model.recipe.isRevealed)
					s.send({ _tag: "RequestedClose" })
					s.emitted(InstallModalEvents.RequestedClose())
					assert.isFalse(s.model.recipe.isRevealed)
				}),
			),
		).resolves.toBeUndefined())

	it("says the commands are unavailable when the key cannot be read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(InstallModal, MODAL_PROPS)
					s.loadFailed("key", toLoadFailure(new Error("Forbidden")))
					s.expect(Locator.text("couldn't load your org's ingest key")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())
})
