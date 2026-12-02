// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../app-requests"
import { ABSENT, dataSource, LINEAR_CONNECTED, PROMETHEUS_TARGET } from "./fixture-data"
import { RetryStatuses } from "./hub-messages"
import { button, givenHub, run, text } from "./hub-scene"
import { ALL_ABSENT, type StatusAnswers } from "./hub-states"

const navigate = (url: string) => Navigate.make({ url, isReplace: false })

/** Linear and a Prometheus target connected, and a ClickHouse data source. */
const connected = (status: "ok" | "error" = "ok"): StatusAnswers => ({
	...ALL_ABSENT,
	linear: { ok: LINEAR_CONNECTED },
	scrapeTargets: { ok: [PROMETHEUS_TARGET] },
	dataSources: { ok: [dataSource(status)] },
})

describe("integrations hub", () => {
	it("reads every status, the clock and the customer for the org", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: ALL_ABSENT })
					const names = Arr.map(s.queryInfo, (entry) => entry.name)
					expect(names).toEqual(
						expect.arrayContaining(["clock", "customer", "linear", "chat", "dataSources"]),
					)
					const linear = Arr.findFirst(s.queryInfo, (entry) => entry.name === "linear")
					expect(Option.getOrThrow(linear).args).toEqual({ orgId: "org_scene" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the data sources read waits on the org's flag", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: ALL_ABSENT, hasDataSources: false })
					const sources = Arr.findFirst(s.queryInfo, (entry) => entry.name === "dataSources")
					expect(Option.getOrThrow(sources).args).toBeUndefined()
					s.expect(text("Query in place")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a connected integration is listed under Connected and its row opens its page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: { ...ALL_ABSENT, linear: { ok: LINEAR_CONNECTED } },
					})
					s.expect(text("Connected")).toExist()
					s.expect(text("Acme Eng")).toExist()
					s.click(button(/^Linear/)).expectExact(navigate("/integrations?integration=linear"))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the hub lists Hazel once, as its chat connector, and its card opens it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: ALL_ABSENT })
					s.expect(button(/Hazel/)).toHaveCount(1)
					s.expect(text("Add the Maple bot to a Hazel workspace")).toExist()
					s.click(button(/Hazel/)).expectExact(navigate("/integrations?integration=chat-hazel"))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("telemetry integrations, data sources and destinations share the Connected list", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: connected() })
					s.expect(text("shop-prod")).toExist()
					s.expect(text("ClickHouse · Production")).toExist()
					s.expect(text("14 tables")).toExist()
					s.expect(text("Acme Eng")).toExist()
					s.expect(text("Query in place")).toExist()
					s.expect(text("Infrastructure")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a connected Prometheus row opens its sources, not the connect flow", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: connected() })
					s.click(button(/^Prometheus/)).expectExact(navigate("/sources?q=Prometheus"))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("standalone PlanetScale targets are Prometheus sources, so their row searches for those", async () => {
		const standalone = { ...PROMETHEUS_TARGET, name: "acme-prod", target_type: "planetscale" as const }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: {
							...connected(),
							scrapeTargets: { ok: [PROMETHEUS_TARGET, standalone] },
							planetscale: { ok: ABSENT.planetscale },
						},
					})
					s.click(button(/^PlanetScale/)).expectExact(navigate("/sources?q=Prometheus"))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a capability filter narrows the list and the shelves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: connected() })
					s.click(button(/^Query/))
					s.expect(text("shop-prod")).toExist()
					s.expect(text("Acme Eng")).toBeAbsent()
					s.expect(text("Infrastructure")).toBeAbsent()
					s.expect(text("Query in place")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failing data source counts as needing attention", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: connected("error"), filter: "attention" })
					s.expect(text("Connection error")).toExist()
					s.expect(text("Acme Eng")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a filter whose chip is gone falls back to everything", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: connected("ok"), filter: "attention" })
					s.expect(text("shop-prod")).toExist()
					s.expect(text("Acme Eng")).toExist()
					s.expect(text("Infrastructure")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed read says so once, and Try again reads only the failed ones again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: { ...ALL_ABSENT, dataSources: { failed: toLoadFailure("boom") } },
					})
					s.expect(text("Couldn't check integration status")).toExist()
					s.click(button("Try again")).expectExact(RetryStatuses.make({ names: ["dataSources"] }))
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a data source row opens its page and a kind card its connect form in Settings", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: connected() })
					s.click(button(/^shop-prod/)).expectExact(
						navigate(`/settings/data-sources?source=${encodeURIComponent(dataSource("ok").id)}`),
					)
					s.resolve(Navigate, Component.noop)
					s.click(button(/^Clerk/)).expectExact(navigate("/settings/data-sources?connect=clerk"))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
