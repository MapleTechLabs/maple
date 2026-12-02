// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { SourcePublicId, type V2Source, V2SourceUsageSummary } from "@maple/domain/http/v2"
import { Component } from "@effect/ui"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { sourceHref } from "../../../page/sources/kit/shared"
import { ShowToast } from "../../app-requests"
import { fixtureSource, sourceHealth } from "./fixture-data"
import { groupSources } from "./groups"
import { ResumeSource, RetrySources, SourcesListMessage as Msg } from "./list-messages"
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

	it("the default source alone shows the empty state, which holds the one connect action", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [DEFAULT_SOURCE] })
					s.expect(link("Default")).toExist()
					s.expect(text("Everything sent with an org ingest key")).toExist()
					s.expect(exactText("Not sending · 1")).toExist()
					s.expect(text("Connect your first source")).toExist()
					s.expect(link("Connect source")).toHaveCount(1)
					s.expect(searchBox).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an added source hides the empty state, and its name links to its page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [checkout, DEFAULT_SOURCE] })
					s.expect(text("Connect your first source")).toBeAbsent()
					s.expect(link("Connect source")).toExist()
					s.expect(exactText("Receiving · 1")).toExist()
					s.expect(link("Checkout")).toHaveAttribute("href", sourceHref(checkout))
					// A name cut off by a narrow list is still readable on hover.
					s.expect(link("Checkout")).toHaveAttribute("title", "Checkout")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a ?q= link opens the list narrowed to it, from an integration's hub row", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [DEFAULT_SOURCE, checkout, billing], q: "billing" })
					s.expect(link("Billing")).toExist()
					s.expect(link("Checkout")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failure shows the error state, and Try again reads the list again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: toLoadFailure(new Error("boom")) })
					s.expect(text("Couldn't load sources")).toExist()
					s.click(button("Try again")).expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("the list's groups", () => {
	const namesOf = (group: ReadonlyArray<V2Source>) => Arr.map(group, (row) => row.name)

	it("sources to fix lead worst first, sending ones rank by what they stored, the rest wait", () => {
		const usage = new Map([
			[checkout.id, { spans: 0, logs: 0, metrics: 0, bytes: 1_000 }],
			[storefront.id, { spans: 0, logs: 0, metrics: 0, bytes: 9_000 }],
		])
		const groups = groupSources(ROWS, usage)
		expect(namesOf(groups.attention)).toEqual(["Cloudflare acme", "prod-eu"])
		expect(namesOf(groups.receiving)).toEqual(["Storefront", "Checkout"])
		// An unused Default source is not a fault: it waits with the paused and the new.
		expect(namesOf(groups.idle)).toEqual(["Billing", "Default", "Staging"])
		expect(namesOf(groupSources(ROWS, null).receiving)).toEqual(["Checkout", "Storefront"])
	})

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

	it("a healthy list has no group for sources to fix", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [DEFAULT_SOURCE, checkout] })
					s.expect(text("Needs attention ·")).toBeAbsent()
					s.expect(link("Checkout")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a source named after its platform says what it collects instead of repeating the name", async () => {
		const named = fixtureSource(8, {
			name: "Cloudflare",
			platform: "cloudflare",
			kind: "integration",
			key_prefix: null,
			health: RECEIVING,
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [DEFAULT_SOURCE, checkout, named] })
					s.expect(text("Zone and Workers analytics")).toExist()
					s.expect(text("Node.js")).toExist()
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

	it("a Default source the gateway refuses still says why", async () => {
		const refused = fixtureSource(1, {
			name: "Default",
			platform: "opentelemetry",
			kind: "default",
			is_default: true,
			key_prefix: null,
			health: sourceHealth("failing", "2026-11-06T11:00:00.000Z", { problem: "Over the ingest quota" }),
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [refused, checkout] })
					s.expect(text("Needs attention ·")).toBeAbsent()
					s.expect(text("Over the ingest quota")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Resume on a paused row resumes it in place and toasts", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: ROWS })
					s.click(button("Resume: Billing")).expectExact(ResumeSource)
					s.resolve(ResumeSource, Msg.SucceededResume())
					s.expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
					s.expect(button("Resume: Billing")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a resume in flight holds the other rows' Resume, and a refusal frees them with a toast", async () => {
		const other = fixtureSource(9, {
			name: "Other",
			status: "paused",
			health: sourceHealth("paused", null),
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenList({ list: [...ROWS, other] })
					s.click(button("Resume: Billing")).expectExact(ResumeSource)
					s.expect(button("Resume: Other")).toBeDisabled()
					s.resolve(ResumeSource, Msg.FailedResume({ failure: toLoadFailure(new Error("boom")) }))
					s.expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
					s.expect(button("Resume: Other")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
