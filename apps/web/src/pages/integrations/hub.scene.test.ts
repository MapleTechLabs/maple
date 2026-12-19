import { Component } from "effect/ui"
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
})
