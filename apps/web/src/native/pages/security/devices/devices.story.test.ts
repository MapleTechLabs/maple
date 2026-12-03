// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Devices scene tests, on the Effect UI page: the on-ramp, the sync notices, the policy
// rows that open in place, the score columns, the refusal and Try again.
import {
	DevicePolicyFinding,
	DevicesResponse,
	IntegrationsForbiddenError,
	IntegrationsPersistenceError,
} from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Array as Arr, Effect, Option, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	allClearDevices,
	authFailedDevices,
	firstSyncDevices,
	firstSyncFailedDevices,
	freeDevices,
	notConnectedDevices,
	premiumDevices,
	staleAllClearDevices,
	syncErrorDevices,
	twoSourceDevices,
} from "../../../../lab/security-devices-fixture"
import { AppRoute, hrefOf } from "../../../../route"
import { securityFixtureEnvelope } from "../fixtures"
import { DevicesPageNoDeps } from "./DevicesPage"
import { DevicesMessage as Msg, RetryDevices } from "./messages"

const props = securityFixtureEnvelope("org_story")
const NOW = Date.UTC(2026, 10, 20, 12, 0)
const FLEET_CARD = hrefOf(AppRoute.Integrations({ search: { integration: "fleet" } }))

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page with the clock and the findings answered. */
const loaded = (devices: DevicesResponse) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(DevicesPageNoDeps, props)
		s.loaded("clock", NOW)
		s.loaded("devices", devices)
		return s
	})

const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const text = (value: string) => Locator.text(value)
const policies = HtmlLocator.role("table", { name: "Failing policies" })
const vulnerabilities = HtmlLocator.role("table", { name: "Vulnerabilities" })

/** The page's `index`th table row (0 is the policies' header) when its text contains `value`. */
const rowWith = (index: number, value: string) =>
	Locator.make(`row ${index} containing ${JSON.stringify(value)}`, (root) =>
		Option.match(Arr.get(HtmlLocator.role("row").all(root), index), {
			onNone: () => [],
			onSome: (row) => (Str.includes(value)(Locator.textOf(row)) ? [row] : []),
		}),
	)

const DISK_ENCRYPTION = /^Show failing devices: Disk encryption enabled, critical, Workstations, 7 of/

describe("security devices", () => {
	it("opening the page reads the clock and the findings, both for the org", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(DevicesPageNoDeps, props)
					s.loaded("clock", NOW)
					s.loaded("devices", premiumDevices(NOW))
					assert.deepStrictEqual(s.queries.devices._tag, "Success")
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no device source is pointed at the Fleet integration card", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(notConnectedDevices)
					s.expect(link("Connect Fleet")).toHaveAttribute("href", FLEET_CARD)
					s.expect(policies).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a server connected but not synced yet says the first sync is on its way", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(firstSyncDevices(NOW))
					s.expect(text("Waiting for the first sync")).toExist()
					s.expect(link("Acme")).toHaveAttribute("href", "https://fleet.acme.dev")
					s.expect(vulnerabilities).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("policies and CVEs list in the order Fleet ranks them, each linking into Fleet", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(premiumDevices(NOW))
					s.expect(link("Acme")).toHaveAttribute("href", "https://fleet.acme.dev")
					s.expect(rowWith(1, "Disk encryption enabled")).toExist()
					s.expect(rowWith(1, "Critical")).toExist()
					s.expect(rowWith(2, "Operating system is up to date")).toExist()
					s.expect(text("7 of 236 devices failing")).toExist()
					s.expect(link("CVE-2024-38063")).toHaveAttribute(
						"href",
						"https://fleet.acme.dev/software/vulnerabilities/CVE-2024-38063",
					)
					// After the 4 policies and the CVE header: highest CVSS first, then the known exploited one.
					s.expect(rowWith(6, "CVE-2024-38063")).toExist()
					s.expect(rowWith(7, "CVE-2024-7971")).toExist()
					s.expect(rowWith(7, "Known exploited")).toExist()
					s.expect(link("+37 more in Fleet")).toHaveAttribute(
						"href",
						"https://fleet.acme.dev/software/vulnerabilities",
					)
					// One source: no source tag between the critical badge and the fleet the policy belongs to.
					s.expect(rowWith(1, "Disk encryption enabledCriticalWorkstations")).toExist()
					// A global policy is set for no one fleet.
					s.expect(rowWith(2, "All fleets")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a policy opens to its failing devices, each linking to the device in Fleet", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(premiumDevices(NOW))
					s.expect(link("mbp-anna")).toBeAbsent()
					s.click(button(DISK_ENCRYPTION))
					s.expect(link("mbp-anna")).toHaveAttribute("href", "https://fleet.acme.dev/hosts/100")
					s.expect(text("Failing devices")).toExist()
					s.expect(link("Open the policy in Fleet")).toHaveAttribute(
						"href",
						"https://fleet.acme.dev/policies/12",
					)
					s.click(
						button(
							/^Hide failing devices: Disk encryption enabled, critical, Workstations, 7 of/,
						),
					)
					s.expect(link("mbp-anna")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a policy with no sampled devices says Maple has no names, not that the source listed none", () =>
		expect(
			run(
				Effect.gen(function* () {
					const premium = premiumDevices(NOW)
					const unsampled = new DevicesResponse({
						...premium,
						policies: Arr.map(
							premium.policies,
							(policy) => new DevicePolicyFinding({ ...policy, failingDevices: [] }),
						),
					})
					const s = yield* loaded(unsampled)
					s.click(button(DISK_ENCRYPTION))
					s.expect(text("Maple has no device names for this policy. Fleet lists them.")).toExist()
					s.expect(text("Failing devices, 0 of 7")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Fleet Free has no scores: no CVSS column, no known exploited tile, one line saying why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(freeDevices(NOW))
					// No account name: the brand links to the server.
					s.expect(link("Fleet")).toHaveAttribute("href", "https://fleet.acme.dev")
					s.expect(vulnerabilities).toExist()
					s.expect(HtmlLocator.role("columnheader", { name: "CVSS" })).toBeAbsent()
					s.expect(text("Known exploited")).toBeAbsent()
					s.expect(text("CVSS scores and known exploited flags need Fleet Premium")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a rejected token says syncing is paused and links to saving a new one, over the last findings", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(authFailedDevices(NOW))
					s.expect(text("Fleet rejected the saved token")).toExist()
					s.expect(link("Save a new token")).toHaveAttribute("href", FLEET_CARD)
					s.expect(policies).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("with two sources each row names its source and each notice names the source it is about", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(twoSourceDevices(NOW))
					s.expect(link("Acme")).toHaveAttribute("href", "https://fleet.acme.dev")
					s.expect(link("Acme EU")).toHaveAttribute("href", "https://fleet-eu.acme.dev")
					s.expect(Locator.text("304", { exact: true })).toExist()
					// Both servers are Fleet, so the tag is the account; the larger failing count leads.
					s.expect(rowWith(1, "Disk encryption enabled")).toExist()
					s.expect(rowWith(1, "CriticalAcmeWorkstations · 7 of")).toExist()
					// The EU source counts no passing devices, so its row gives the failing count alone.
					s.expect(rowWith(2, "CriticalAcme EUAll fleets · 3 devices failing")).toExist()
					s.expect(
						Locator.text("Fleet rejected the saved token for Acme EU", { exact: true }),
					).toExist()
					s.expect(
						Locator.text("Fleet rejected the saved token for Acme", { exact: true }),
					).toBeAbsent()
					s.expect(link("Save a new token")).toHaveAttribute("href", FLEET_CARD)
					// The rest past the 500 links to the source that has it, named by its account.
					s.expect(link("+37 more in Acme")).toHaveAttribute(
						"href",
						"https://fleet.acme.dev/software/vulnerabilities",
					)
					s.expect(link("+37 more in Fleet")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the same policy id on two sources opens only the one clicked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(twoSourceDevices(NOW))
					s.click(
						button(
							/^Show failing devices: Disk encryption enabled, critical, Acme EU, All fleets, 3 devices failing/,
						),
					)
					s.expect(link("Open the policy in Fleet")).toHaveAttribute(
						"href",
						"https://fleet-eu.acme.dev/policies/12",
					)
					s.expect(
						button(
							/^Show failing devices: Disk encryption enabled, critical, Acme, Workstations, 7 of/,
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed sync shows its error and keeps the last findings", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(syncErrorDevices(NOW))
					s.expect(text("The last sync failed")).toExist()
					s.expect(text("Fleet did not answer within 30 seconds.")).toExist()
					s.expect(vulnerabilities).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an all-clear says which policies the source reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(allClearDevices(NOW))
					s.expect(text("No failing policies")).toExist()
					s.expect(text("each fleet's and those for devices in no fleet")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an all-clear from before a failed sync says it may be out of date", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(staleAllClearDevices(NOW))
					s.expect(text("The last sync failed")).toExist()
					s.expect(text("at the last sync that worked")).toExist()
					s.expect(text("Every enrolled device passes every policy")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a CVE links to its details page beside its page in the source", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(premiumDevices(NOW))
					s.expect(link("Details of CVE-2024-38063")).toHaveAttribute(
						"href",
						"https://nvd.nist.gov/vuln/detail/CVE-2024-38063",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a first sync that failed shows its error instead of waiting", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded(firstSyncFailedDevices(NOW))
					s.expect(text("The first sync failed")).toExist()
					s.expect(text("Fleet answered 500.")).toExist()
					s.expect(text("Waiting for the first sync")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a viewer without security access is told who can open it, not shown an error", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DevicesPageNoDeps, props)
					s.loaded("clock", NOW)
					s.loadFailed(
						"devices",
						toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" })),
					)
					s.expect(text("Security is visible to org admins and engineers only")).toExist()
					s.expect(button("Try again")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed read is an error that retries into the findings", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DevicesPageNoDeps, props)
					s.loaded("clock", NOW)
					s.loadFailed(
						"devices",
						toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" })),
					)
					s.expect(text("Couldn't load device findings")).toExist()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(button("Try again")).expectExact(RetryDevices)
					s.resolve(RetryDevices, Component.noop)
					s.loaded("devices", premiumDevices(NOW))
					s.expect(policies).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
