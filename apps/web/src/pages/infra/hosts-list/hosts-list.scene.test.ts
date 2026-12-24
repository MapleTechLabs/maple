// What `/infra/hosts` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { host, INGEST_KEY, NOW, type HostRow, type HostsSearch, WINDOW } from "./fixture-data"
import { hostsFixtureProps } from "./fixtures"
import { CompleteHostsReloadSpin, HostsListMessage, HostsListPageNoDeps } from "./HostsListPage"
import { InstallModal } from "../kit/InstallModal"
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

it("hosts list", async () => {
	// renders loaded hosts busiest first, and a scope cell writes the scope to the URL
	await expect(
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
	).resolves.toBeUndefined()

	// a host with a full disk leads one with a busier CPU
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn([host("busy-cpu", 0.6), host("full-disk", 0.1, { diskPct: 0.97 })])
				const rows = HtmlLocator.role("link", { name: /busy-cpu|full-disk/ })
				const topRow = Locator.make("the top host row", (root) =>
					Arr.take(Locator.all(root, rows), 1),
				)
				s.expect(topRow).toHaveAttribute("href", "/infra/hosts/full-disk?timePreset=12h")
			}),
		),
	).resolves.toBeUndefined()

	// shows the setup state for an empty org, with Add host only there
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn([])
				s.expect(Locator.text("No hosts reporting yet")).toHaveCount(1)
				s.expect(HtmlLocator.role("button", { name: "Add host" })).toHaveCount(1)
			}),
		),
	).resolves.toBeUndefined()

	// toggles an OS facet option into the URL and narrows the table to matching hosts
	await expect(
		run(
			Effect.gen(function* () {
				const hosts = [
					host("linux-api", 0.5, {
						osType: " linux ",
						hostArch: "amd64",
						cloudProvider: "aws",
					}),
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
	).resolves.toBeUndefined()

	// sorts by name ascending from a column head, then flips; the URL keeps the order for Back
	await expect(
		run(
			Effect.gen(function* () {
				const hosts = [host("b-host", 0.7), host("a-host", 0.2)]
				const s = yield* drawn(hosts)
				s.click(HtmlLocator.role("button", { name: "Host" })).expectExact(Navigate)
				assert.strictEqual(navigatedTo(s), "/infra/hosts?sortBy=hostName&sortDir=asc")

				const byName = yield* drawn(hosts, { sortBy: "hostName", sortDir: "asc" })
				const rows = HtmlLocator.role("link", { name: /-host/ })
				const topRow = Locator.make("the top host row", (root) =>
					Arr.take(Locator.all(root, rows), 1),
				)
				byName.expect(topRow).toHaveAttribute("href", "/infra/hosts/a-host?timePreset=12h")
				byName.click(HtmlLocator.role("button", { name: "Host" })).expectExact(Navigate)
				assert.strictEqual(navigatedTo(byName), "/infra/hosts?sortBy=hostName&sortDir=desc")
			}),
		),
	).resolves.toBeUndefined()

	// reloads: the window re-reads, every infra read is invalidated, and the spin ends
	await expect(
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
	).resolves.toBeUndefined()
})

const MODAL_PROPS = { id: "infra-hosts-install", orgId: "org_acme", defaultTab: "hosts", open: true } as const

it("install modal", async () => {
	// masks the key until revealed and keeps the host tab
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(InstallModal, MODAL_PROPS)
				s.loaded("key", INGEST_KEY)
				s.expect(Locator.text("Install a collector")).toHaveCount(1)
				s.expect(HtmlLocator.role("tab", { name: /Host/ })).toHaveAttribute("aria-selected", "true")
				s.expect(Locator.text(INGEST_KEY)).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()

	// says the commands are unavailable when the key cannot be read
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(InstallModal, MODAL_PROPS)
				s.loadFailed("key", toLoadFailure(new Error("Forbidden")))
				s.expect(Locator.text("couldn't load your organization's ingest key")).toHaveCount(1)
			}),
		),
	).resolves.toBeUndefined()
})
