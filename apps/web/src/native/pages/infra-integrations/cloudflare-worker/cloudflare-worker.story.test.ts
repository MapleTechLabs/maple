// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/cloudflare/workers/$scriptName` asks for and derives, ported from the Foldkit scene tests.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { Release, WorkerRow } from "../../../../page/infra-integrations/cloudflare/data"
import { RefreshCloudflareIngest, RefreshCloudflareInfra } from "../../../queries/cloudflare-infra"
import { pageOf } from "./derive"
import { status } from "../cloudflare-list/fixture-data"
import { NOW } from "./fixture-data"
import { workerFixtureProps } from "./fixtures"
import { CompleteWorkerReloadSpin, WorkerMessage as Msg, WorkerPageNoDeps } from "./WorkerPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }

const worker = (accountId: string): WorkerRow => ({
	serviceName: "cloudflare-worker/edge-router",
	accountId,
	scriptName: "edge-router",
	requests: 100,
	errors: 0,
	errorRate: 0,
	subrequests: 0,
	cpuP50Ms: 1,
	cpuP99Ms: 2,
	durationP50Ms: 3,
	durationP99Ms: 4,
})

const release = (commitSha: string, firstSeen: string): Release => ({
	serviceName: "edge-router",
	commitSha,
	firstSeen,
	spanCount: 10,
	errorCount: 2,
})

const entered = (search: { readonly account?: string } = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			WorkerPageNoDeps,
			workerFixtureProps("org_acme", { scriptName: "edge-router", search }),
		)
		s.keepPending("chartRuntime").keepPending("themeColors").keepPending("status").keepPending("usage")
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

const keepReads = (s: Steps) =>
	s.keepPending("detail").keepPending("workers").keepPending("platform").keepPending("releases")

describe("cloudflare worker", () => {
	it("the window asks for the detail, the list rollups and the releases of the script", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ account: "acct_b" })
					assert.deepInclude(argsOf(s, "detail"), {
						...WINDOW,
						serviceName: "cloudflare-worker/edge-router",
						accountId: "acct_b",
					})
					assert.deepInclude(argsOf(s, "workers"), WINDOW)
					assert.deepInclude(argsOf(s, "platform"), WINDOW)
					assert.deepInclude(argsOf(s, "releases"), { ...WINDOW, services: ["edge-router"] })
					keepReads(s)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads every Cloudflare read; the ingest poll reads the connection again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					keepReads(s)
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshCloudflareInfra).resolve(RefreshCloudflareInfra, Component.noop)
					s.resolve(CompleteWorkerReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
					s.send(Msg.TickedIngestPoll({ nowMs: 31 * 60_000 }))
						.expectHas(RefreshCloudflareIngest)
						.resolve(RefreshCloudflareIngest, Component.noop)
					assert.strictEqual(s.model.tickedMs, 31 * 60_000)
				}),
			),
		).resolves.toBeUndefined())

	it("releases trace the Worker; versions first seen after the opening bucket are deploys", () => {
		const data = pageOf({
			scriptName: "edge-router",
			search: {},
			window: WINDOW,
			status: status(),
			workers: [worker("acc_a")],
			platform: null,
			releases: [
				release("aaaaaaa1111", "2026-10-01T00:00:00.000Z"),
				release("bbbbbbb2222", "2026-10-01T06:00:00.000Z"),
			],
		})
		expect(data.traced).toEqual({ service: "edge-router", spans: 20, errors: 4 })
		expect(Arr.map(data.markers, (marker) => marker.label)).toEqual(["bbbbbbb"])
		expect(data.currentVersion).toBe("bbbbbbb2222")
	})

	it("a script name shared across accounts drops the releases, which carry no account", () => {
		const data = pageOf({
			scriptName: "edge-router",
			search: { account: "acc_a" },
			window: WINDOW,
			status: status(),
			workers: [worker("acc_a"), worker("acc_b")],
			platform: null,
			releases: [release("aaaaaaa1111", "2026-10-01T06:00:00.000Z")],
		})
		expect(data.row?.accountId).toBe("acc_a")
		expect(data.traced).toBeNull()
		expect(data.markers).toEqual([])
	})
})
