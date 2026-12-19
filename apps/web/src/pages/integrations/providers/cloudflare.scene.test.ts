// Cloudflare's card in a Story and an HtmlScene: the zone board, "Manage zones", the feature
// switches, the settling re-reads, the connect hooks and grants. Ports `cloudflare.scene.test.ts`
// and `cloudflare-zones.scene.test.ts`, and the module's hooks from `provider-modules.test.ts`.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { IntegrationsForbiddenError } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"

import { RetryStatuses } from "../hub-messages"
import { CloudflareCardMessage as Msg } from "./cloudflare"
import { cloudflareProps, seededCloudflareCard } from "./cloudflare-fixtures"
import { CF_LIVE, CF_MIXED, CF_USAGE } from "./cloudflare-fixtures-data"
import { SaveCloudflareFeatures, SaveCloudflareZones } from "./cloudflare-model"
import type { CloudflareCase } from "./cloudflare-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })
const checkbox = (name: string) => HtmlLocator.role("checkbox", { name })
const reread = RetryStatuses.make({ names: ["cloudflare"] })
const refused = toLoadFailure(
	new IntegrationsForbiddenError({ message: "Only org admins can manage integrations" }),
)

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)
const LIVE: CloudflareCase = { status: { ok: CF_LIVE }, usage: { ok: CF_USAGE } }

const given = (c: CloudflareCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededCloudflareCard(c), cloudflareProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		if (c.usage === undefined) s.keepPending("usage")
		else if ("ok" in c.usage) s.loaded("usage", c.usage.ok)
		else s.loadFailed("usage", c.usage.failed)
		// The chart host never loads here, so no sparkline Mount runs.
		s.keepPending("chartRuntime")
		return s
	})

const story = (c: CloudflareCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededCloudflareCard(c), cloudflareProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.usage !== undefined && "ok" in c.usage) s.loaded("usage", c.usage.ok)
		s.keepPending("chartRuntime")
		return s
	})
describe("Cloudflare card", () => {
	it("zone sort flips the active column; a new column starts by its natural order", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.send(Msg.ClickedZoneSort({ key: "name" }))
					expect(s.model.zoneSort).toEqual({ key: "name", dir: "asc" })
					s.send(Msg.ClickedZoneSort({ key: "name" }))
					expect(s.model.zoneSort.dir).toBe("desc")
					s.send(Msg.ClickedZoneSort({ key: "requests" }))
					expect(s.model.zoneSort).toEqual({ key: "requests", dir: "desc" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a status chip filters the board; unpressing it falls back to All", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: CF_MIXED }, usage: { ok: CF_USAGE } })
					s.expect(text("Paused by you")).toExist()
					s.click(button(/^Issues/))
					s.expect(text("Paused by you")).toBeAbsent()
					s.expect(text("old.acme.com")).toExist()
					s.click(button(/^Issues/))
					s.expect(text("Paused by you")).toExist()
					s.type(HtmlLocator.role("textbox", { name: "Filter zones by name" }), "nothing.example")
					s.expect(text('No zones match "nothing.example"')).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Cloudflare Manage zones", () => {
	it("unchecking a zone and saving sends every zone of the account with its choice", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(LIVE)
					s.click(button("Manage zones"))
					s.expect(checkbox("staging.acme.com")).toHaveAttribute("aria-checked", "false")
					s.click(checkbox("acme.com"))
					s.click(button("Save zones")).expectExact(SaveCloudflareZones)
					expect(argsOf(s)).toEqual([
						{
							accounts: [
								{
									accountId: "acc_acme",
									accountName: "Acme",
									watchNewZones: true,
									zones: [
										{ id: "z1", name: "acme.com", watched: false },
										{ id: "z2", name: "api.acme.com", watched: true },
										{ id: "z3", name: "staging.acme.com", watched: false },
									],
								},
							],
						},
					])
					// A refused save keeps the draft open, says why and re-reads the status.
					s.fail(SaveCloudflareZones, refused).expectExact(reread)
					s.resolve(RetryStatuses, Component.noop)
					s.expect(text("Only org admins can manage integrations")).toExist()
					s.expect(checkbox("acme.com")).toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Select none applies to the zones the name filter shows", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.send(Msg.ClickedManageZones())
					s.send(Msg.ChangedManagedZoneSearch({ value: " API " }))
					s.send(Msg.ClickedSetAccountZones({ accountId: "acc_acme", watched: false }))
					s.send(Msg.ToggledWatchNewZones({ accountId: "acc_acme" }))
					const account = s.model.zoneDraft[0]
					expect(account?.watchNewZones).toBe(false)
					expect(Arr.map(account?.zones ?? [], (zone) => [zone.name, zone.watched])).toEqual([
						["acme.com", true],
						["api.acme.com", false],
						["staging.acme.com", false],
					])
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Cloudflare feature switches", () => {
	it("a switch flips at once and saves alone; a refused save puts it back, says why and re-reads", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(LIVE)
					s.expect(toggle("DNS queries")).toHaveAttribute("aria-checked", "true")
					s.click(toggle("DNS queries")).expectExact(SaveCloudflareFeatures)
					expect(argsOf(s)).toEqual([{ flag: "dnsEnabled", enabled: false }])
					s.expect(toggle("DNS queries")).toHaveAttribute("aria-checked", "false")
					s.expect(toggle("Workers")).toHaveAttribute("aria-disabled", "true")
					s.fail(SaveCloudflareFeatures, refused).expectExact(reread)
					s.resolve(RetryStatuses, Component.noop)
					s.expect(toggle("DNS queries")).toHaveAttribute("aria-checked", "true")
					s.expect(text("Only org admins can manage integrations")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
