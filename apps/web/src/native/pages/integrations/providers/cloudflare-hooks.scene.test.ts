// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Cloudflare's card hearing the page's connect flow (start, closed popup, connect, disconnect), its
// settling re-reads, and grants. Ports the Cloudflare hooks of `provider-modules.test.ts` and
// `cloudflare.scene.test.ts`'s ingest poll.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { MEMBER } from "../detail/piece-states"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { CloudflareCardMessage as Msg } from "./cloudflare"
import { cloudflareProps, seededCloudflareCard } from "./cloudflare-fixtures"
import { CF_ABSENT, CF_COLLECTING, CF_LIVE, CF_USAGE, CF_USAGE_EMPTY } from "./cloudflare-fixtures-data"
import {
	PrimeCloudflare,
	RefreshCloudflareUsage,
	SaveCloudflareFeatures,
	SaveCloudflareZones,
} from "./cloudflare-model"
import type { CloudflareCase } from "./cloudflare-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const reread = RetryStatuses.make({ names: ["cloudflare"] })
const refreshUsage = RefreshCloudflareUsage.make({})

const namesOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly name: string } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.name)
const keysOf = (subscriptions: ReadonlyArray<string>, name: string) =>
	Arr.filter(subscriptions, Str.startsWith(`${name}:`))

const LIVE: CloudflareCase = { status: { ok: CF_LIVE }, usage: { ok: CF_USAGE } }

const story = (c: CloudflareCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededCloudflareCard(c), cloudflareProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("status", c.status.ok)
		if (c.usage !== undefined && "ok" in c.usage) s.loaded("usage", c.usage.ok)
		s.keepPending("chartRuntime")
		return s
	})

describe("Cloudflare card connect hooks", () => {
	it("a new attempt primes again; a connect primes once, and the prime's answer settles it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.props((props) => ({ ...props, connectedVersion: 1 }))
					expect(keysOf(s.subscriptions, "cloudflare-connected")).toEqual([
						"cloudflare-connected:1",
					])
					s.send(Msg.Connected({ version: 1 })).expectExact(PrimeCloudflare)
					s.keepPending(PrimeCloudflare)
					// A relayed connect while the prime is out does not prime twice.
					s.send(Msg.Connected({ version: 2 }))
					expect(namesOf(s)).toEqual([PrimeCloudflare.key])
					s.resolve(PrimeCloudflare, { isConnected: true, isOk: true })
					expect(s.model).toMatchObject({ isPrimed: true, isPriming: false })
					// Primed against a live grant: a later connect of the same attempt does nothing.
					s.send(Msg.Connected({ version: 3 }))
					expect(s.pending).toHaveLength(0)
					// The next popup attempt primes again.
					s.props((props) => ({ ...props, connectAttempt: 2 }))
					expect(keysOf(s.subscriptions, "cloudflare-attempt")).toEqual(["cloudflare-attempt:2"])
					s.send(Msg.StartedAttempt({ attempt: 2 }))
					expect(s.model.isPrimed).toBe(false)
					s.send(Msg.Connected({ version: 4 })).expectExact(PrimeCloudflare)
					// A prime that found no grant yet leaves the next connect free to prime.
					s.resolve(PrimeCloudflare, { isConnected: false, isOk: true })
					expect(s.model.isPrimed).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a closed popup re-reads the usage and primes in case the grant landed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.props((props) => ({ ...props, connectAttempt: 1, closedAttempt: 1 }))
					expect(keysOf(s.subscriptions, "cloudflare-closed")).toEqual(["cloudflare-closed:1"])
					s.send(Msg.ClosedPopup({ attempt: 1 }))
					expect(namesOf(s)).toEqual([RefreshCloudflareUsage.key, PrimeCloudflare.key])
					s.resolve(RefreshCloudflareUsage, Component.noop)
					s.resolve(PrimeCloudflare, { isConnected: true, isOk: true })
					// The same close heard again changes nothing.
					s.send(Msg.ClosedPopup({ attempt: 1 }))
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a disconnect re-reads the usage; a status that was never connected does not", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.send(Msg.ReadConnection({ isConnected: true }))
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ReadConnection({ isConnected: false })).expectExact(refreshUsage)
					s.resolve(RefreshCloudflareUsage, Component.noop)
					const t = yield* story({ status: { ok: CF_ABSENT }, usage: { ok: CF_USAGE_EMPTY } })
					t.send(Msg.ReadConnection({ isConnected: false }))
					expect(t.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a fresh connection re-reads its status and usage every 30 s until it is live", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: CF_COLLECTING }, usage: { ok: CF_USAGE_EMPTY } })
					expect(keysOf(s.subscriptions, "cloudflare-settling")).toEqual([
						"cloudflare-settling:true",
					])
					s.send(Msg.TickedIngest({ nowMs: INTEGRATIONS_NOW + 30_000 }))
					expect(s.model.clockMs).toBe(INTEGRATIONS_NOW + 30_000)
					expect(namesOf(s)).toEqual([RetryStatuses.key, RefreshCloudflareUsage.key])
					expect(s.pending[0]?.command.args).toEqual(reread.args)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(RefreshCloudflareUsage, Component.noop)
					s.loaded("status", CF_LIVE)
					s.loaded("usage", CF_USAGE)
					expect(keysOf(s.subscriptions, "cloudflare-settling")).toEqual([
						"cloudflare-settling:false",
					])
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Cloudflare card grants", () => {
	it("a member sees Manage zones and every switch locked, and nothing they send saves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(seededCloudflareCard({ ...LIVE, grants: MEMBER }), {
						...cloudflareProps({ ...LIVE, grants: MEMBER }),
					})
					s.loaded("status", CF_LIVE)
					s.loaded("usage", CF_USAGE)
					s.keepPending("chartRuntime")
					s.expect(HtmlLocator.role("button", { name: "Manage zones" })).toHaveAttribute("disabled")
					s.expect(HtmlLocator.role("switch", { name: "DNS queries" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					const t = yield* story({ ...LIVE, grants: MEMBER })
					t.send(Msg.ClickedManageZones())
					expect(t.model.isZonesOpen).toBe(false)
					t.send(Msg.SubmittedZoneSettings())
					t.send(Msg.ToggledFeature({ flag: "dnsEnabled" }))
					expect(namesOf(t)).not.toContain(SaveCloudflareZones.key)
					expect(namesOf(t)).not.toContain(SaveCloudflareFeatures.key)
					expect(t.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIVE)
					s.send(Msg.ClickedManageZones())
					expect(s.model.isZonesOpen).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})
})
