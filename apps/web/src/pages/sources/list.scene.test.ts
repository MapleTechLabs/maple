import { SourcePublicId, type V2Source, V2SourceUsageSummary } from "@maple/domain/http/v2"

import { Locator } from "effect/ui/testing"

import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"

import { fixtureSource, sourceHealth } from "./fixture-data"

import { button, exactText, givenList, link, run, searchBox, text } from "./list-scene"

/** An unused Default source: the org's keys are simply idle. */
const DEFAULT_SOURCE = fixtureSource(1, {
	name: "Default",
	platform: "opentelemetry",
	kind: "default",
	is_default: true,
	key_prefix: null,
	health: sourceHealth("pending", null),
})
const RECEIVING = sourceHealth("healthy", "2026-11-06T11:56:00.000Z")
const encodeSourceId = Schema.encodeSync(SourcePublicId)

const summary = (data: ReadonlyArray<Readonly<{ source: V2Source; bytes: number }>>) =>
	Schema.decodeSync(V2SourceUsageSummary)({
		object: "source_usage_summary",
		window_start: "2026-11-05T13:00:00.000Z",
		window_end: "2026-11-06T12:00:00.000Z",
		data: Arr.map(data, ({ source, bytes }) => ({
			source_id: encodeSourceId(source.id),
			spans: 1200,
			logs: 300,
			metrics: 0,
			bytes,
		})),
	})

const checkout = fixtureSource(2, { name: "Checkout", health: RECEIVING })
const storefront = fixtureSource(3, { name: "Storefront", platform: "browser", health: RECEIVING })
const cluster = fixtureSource(4, {
	name: "prod-eu",
	platform: "kubernetes",
	health: sourceHealth("stale", "2026-11-06T09:00:00.000Z"),
})
const cloudflare = fixtureSource(5, {
	name: "Cloudflare acme",
	platform: "cloudflare",
	kind: "integration",
	key_prefix: null,
	health: sourceHealth("failing", null, {
		problem: "Token revoked",
		resources: { total: 3, unhealthy: 1 },
	}),
})
const billing = fixtureSource(6, { name: "Billing", status: "paused", health: sourceHealth("paused", null) })
const staging = fixtureSource(7, { name: "Staging", health: sourceHealth("pending", null) })
const ROWS = [DEFAULT_SOURCE, checkout, storefront, cluster, cloudflare, billing, staging]

describe("sources list", () => {
	it("reads the clock, the list and the volumes for the org", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList()
					const names = Arr.map(s.queryInfo, (entry) => entry.name)
					expect(names).toEqual(expect.arrayContaining(["clock", "list", "usage"]))
					const list = Arr.findFirst(s.queryInfo, (entry) => entry.name === "list")
					expect(Option.getOrThrow(list).args).toEqual({ orgId: "org_scene" })
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("the list's groups", () => {
	it("a source to fix says why, under the label that groups it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: ROWS })
					s.expect(exactText("Needs attention · 2")).toExist()
					s.expect(text("1 of 3 unhealthy · Token revoked")).toExist()
					s.expect(text("No recent data · last data 3h ago")).toExist()
					s.expect(exactText("Receiving · 2")).toExist()
					s.expect(exactText("Not sending · 3")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each sending source shows what it stored, and the org total leaves out deleted sources", async () => {
		const deleted = fixtureSource(9, { name: "Deleted" })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({
						list: ROWS,
						usage: summary([
							{ source: checkout, bytes: 2_000_000 },
							{ source: storefront, bytes: 600_000 },
							{ source: deleted, bytes: 9_000_000 },
						]),
					})
					s.expect(text("2.0 MB")).toExist()
					s.expect(text("600 KB")).toExist()
					s.expect(text("2.6 MB")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("search narrows every group by name or platform, and says when nothing matches", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: ROWS })
					s.type(searchBox, "kubernetes")
					s.expect(link("prod-eu")).toExist()
					s.expect(link("Checkout")).toBeAbsent()
					s.expect(text("Receiving ·")).toBeAbsent()
					s.type(searchBox, "nothing like this")
					s.expect(text("No sources match")).toExist()
					// The empty state's, beside the search field's own clear button.
					s.click(Locator.inside(Locator.attr("data-slot", "empty"), button("Clear search")))
					s.expect(link("Checkout")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a source the gateway refuses says why on its row", async () => {
		const expired = fixtureSource(8, {
			name: "Expired",
			status: "expired",
			expires_at: "2026-11-05T12:00:00.000Z",
			health: sourceHealth("disconnected", null, { problem: "The token expired; senders get 401" }),
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [DEFAULT_SOURCE, expired] })
					s.expect(exactText("Needs attention · 1")).toExist()
					s.expect(text("The token expired; senders get 401")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
