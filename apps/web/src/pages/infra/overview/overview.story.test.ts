// What `/infra` draws and asks for, ported from the Foldkit overview scene test
// (`page/infra/overview/overview.scene.test.ts`). Worst-first order is held by the `loaded` baseline.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, expect, it } from "vitest"
import { type IntegrationFlags } from "../../../data/infra-surfaces"
import type { NavSurface } from "../../../root/shell/nav"
import { ReadInfraSurfaces } from "../../../app-requests"
import { RetryInfraOverview } from "../../../queries/infra-overview"
import { CLOUDFLARE_ONLY, NOW, READINGS, WINDOW } from "./fixture-data"
import { overviewFixtureProps } from "./fixtures"
import { OverviewPageNoDeps } from "./OverviewPage"
import { SOURCE_IDS, type SourceId } from "./sources"
import { summarizePods, summarizeVercel } from "./summaries"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page over the shell's statuses, its window resolved. */
const entered = (
	integrations: IntegrationFlags = CLOUDFLARE_ONLY,
	remembered: ReadonlyArray<NavSurface> | null = null,
) =>
	Effect.gen(function* () {
		const props = overviewFixtureProps("org_acme", { integrations })
		const s = yield* HtmlScene.make(OverviewPageNoDeps, {
			...props,
			context: { ...props.context, infra: { ...props.context.infra, remembered } },
		})
		// Entry asks the shell for its statuses (and the sidebar's probe).
		s.expectHas(ReadInfraSurfaces).resolve(ReadInfraSurfaces, Component.noop)
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const isAsked = (s: Steps, name: string) =>
	Option.isSome(Arr.findFirst(s.queryInfo, (query) => query.name === name && query.args !== undefined))

/** The source reads the page has asked for. */
const asked = (s: Steps): ReadonlyArray<SourceId> => Arr.filter(SOURCE_IDS, (id) => isAsked(s, id))

const keep = (s: Steps, names: ReadonlyArray<SourceId | "presence">) =>
	Arr.forEach(names, (name) => s.keepPending(name))

const failure: LoadFailure = { ...toLoadFailure("boom"), recovery: "retry", retryable: false }

it("infra overview", async () => {
	// probes the window's presence and reads no source until the org's sources are known
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.isTrue(isAsked(s, "presence"))
				assert.deepEqual(asked(s), [])
				s.expect(
					Locator.text("Checking which sources report. What needs a look comes first."),
				).toHaveCount(1)
				keep(s, ["presence"])
			}),
		),
	).resolves.toBeUndefined()

	// once presence answers only the org's sources are read, a connected provider with no data included
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("presence", ["hosts"])
				assert.deepEqual(asked(s), ["hosts", "cloudflare"])
				s.loaded("hosts", READINGS.hosts)
				s.expect(Locator.text("6 hosts")).toHaveCount(1)
				keep(s, ["cloudflare"])
			}),
		),
	).resolves.toBeUndefined()

	// a failed probe with no remembered set shows every source rather than hiding one
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loadFailed("presence", failure)
				assert.deepEqual(asked(s), SOURCE_IDS)
				keep(s, SOURCE_IDS)
			}),
		),
	).resolves.toBeUndefined()

	// every source failing for one reason shows it once; Try again reads the sources again
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("presence", ["hosts"])
				s.loadFailed("hosts", failure)
				s.loadFailed("cloudflare", failure)
				s.expect(HtmlLocator.role("alert")).toHaveCount(1)
				s.expect(Locator.text("Couldn't check your sources")).toHaveCount(1)
				s.click(HtmlLocator.role("button", { name: "Try again" }))
					.expectExact(RetryInfraOverview)
					.resolve(RetryInfraOverview, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a connected Vercel team is read, and a project serving 5xx is a finding that opens its page
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered({ ...CLOUDFLARE_ONLY, vercel: true })
				s.loaded("presence", [])
				assert.deepEqual(asked(s), ["cloudflare", "vercel"])
				s.loaded("vercel", {
					summary: summarizeVercel([
						{
							projectId: "prj_api",
							projectName: "api",
							serviceName: "api",
							requests: 10_000,
							requests4xx: 0,
							requests5xx: 900,
							cacheHits: 0,
							cacheLookups: 0,
							errorLogs: 12,
							lastSeen: "2026-10-01T11:59:00.000Z",
							p50DurationMs: null,
							p95DurationMs: null,
							invocations: 0,
							coldStarts: 0,
						},
					]),
				})
				s.loaded("cloudflare", READINGS.cloudflare)
				s.expect(HtmlLocator.role("link", { name: /api returning 9.0% 5xx/ })).toHaveAttribute(
					"href",
					"/infra/vercel/prj_api?timePreset=1h",
				)
			}),
		),
	).resolves.toBeUndefined()
})

it("a source with more problems than it lists says how many, and links to all of them", async () => {
	const failing = (index: number): Parameters<typeof summarizeVercel>[0][number] => ({
		projectId: `prj_${index}`,
		projectName: `api-${index}`,
		serviceName: "api",
		requests: 10_000,
		requests4xx: 0,
		requests5xx: 900,
		cacheHits: 0,
		cacheLookups: 0,
		errorLogs: 12,
		lastSeen: "2026-10-01T11:59:00.000Z",
		p50DurationMs: null,
		p95DurationMs: null,
		invocations: 0,
		coldStarts: 0,
	})
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered({ ...CLOUDFLARE_ONLY, vercel: true })
				s.loaded("presence", [])
				s.loaded("vercel", { summary: summarizeVercel(Arr.makeBy(5, failing)) })
				s.loaded("cloudflare", READINGS.cloudflare)
				s.expect(HtmlLocator.role("link", { name: /returning 9.0% 5xx/ })).toHaveCount(3)
				s.expect(HtmlLocator.role("link", { name: /2 more needing a look/ })).toHaveAttribute(
					"href",
					"/infra/vercel?timePreset=1h",
				)
			}),
		),
	).resolves.toBeUndefined()
})

it("pods with no limits are the headline until one is at its limit", () => {
	const headline = (saturatedPods: number, unboundedPods: number) =>
		summarizePods({ livePods: 8, endedPods: 0, saturatedPods, elevatedPods: 0, unboundedPods }).headline
	expect(headline(0, 0)).toBe("no pod at its limit")
	expect(headline(0, 3)).toBe("3 pods with no limits")
	expect(headline(1, 3)).toBe("1 pod at limit")
})
