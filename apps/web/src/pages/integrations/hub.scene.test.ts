import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { expect, it } from "vitest"
import { Navigate } from "../../app-requests"
import { ABSENT, dataSource, LINEAR_CONNECTED, LINEAR_ISSUES_OFF, PROMETHEUS_TARGET } from "./fixture-data"
import { RetryStatuses } from "./hub-messages"
import { button, givenHub, run, text } from "./hub-scene"
import { CF_REFUSED, CF_WORKERS_REFUSED } from "./providers/cloudflare-fixtures-data"
import { chatList } from "./providers/chat-states"
import { PS_REVOKED } from "./providers/planetscale-states"
import { SUPABASE_CONNECTED } from "./providers/supabase-states"
import { ALL_ABSENT, type StatusAnswers } from "./hub-states"

const navigate = (url: string) => Navigate.make({ url, isReplace: false })

/** Linear and a Prometheus target connected, and a ClickHouse data source. */
const connected = (status: "ok" | "error" = "ok"): StatusAnswers => ({
	...ALL_ABSENT,
	linear: { ok: LINEAR_CONNECTED },
	scrapeTargets: { ok: [PROMETHEUS_TARGET] },
	dataSources: { ok: [dataSource(status)] },
})

it("integrations hub", async () => {
	// reads every status, the clock and the customer for the org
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

	// the data sources read waits on the org's flag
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

	// standalone PlanetScale targets are Prometheus sources, so their row searches for those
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

	// Cloudflare refusing the account stops every zone, which is not healthy
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* givenHub({
					statuses: { ...connected(), cloudflare: { ok: CF_REFUSED } },
				})
				s.expect(button(/^Cloudflare.*Traffic collection paused/)).toExist()
				const workers = yield* givenHub({
					statuses: { ...connected(), cloudflare: { ok: CF_WORKERS_REFUSED } },
				})
				workers.expect(button(/^Cloudflare.*Workers sync failing/)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// scraping switched off on every target is paused, not healthy
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* givenHub({
					statuses: {
						...connected(),
						scrapeTargets: { ok: [{ ...PROMETHEUS_TARGET, enabled: false }] },
					},
				})
				s.expect(button(/^Prometheus.*Paused/)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a revoked PlanetScale grant asks to reconnect, whatever the last poll said
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* givenHub({
					statuses: { ...connected(), planetscale: { ok: PS_REVOKED } },
				})
				s.expect(button(/^PlanetScale.*Reconnect PlanetScale/)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a Supabase project whose logs fail is not healthy
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* givenHub({
					statuses: { ...connected(), supabase: { ok: SUPABASE_CONNECTED } },
				})
				s.expect(button(/^Supabase.*Logs failing for 1 project/)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// Linear and a chat workspace say what is switched off
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* givenHub({
					statuses: {
						...connected(),
						linear: { ok: LINEAR_ISSUES_OFF },
						chat: { ok: chatList({ workspaces: 1, isAlerting: false }) },
					},
				})
				s.expect(button(/^Linear.*Incident issues off/)).toExist()
				s.expect(button(/^Hazel.*Agent ready, alerts off/)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a failed read says so once, and Try again reads only the failed ones again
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
