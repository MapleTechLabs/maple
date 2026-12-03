// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra` draws and asks for, ported from the Foldkit overview scene test
// (`page/infra/overview/overview.scene.test.ts`). Worst-first order is held by the `loaded` baseline.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { type IntegrationFlags, PENDING_INTEGRATIONS } from "../../../../data/infra-surfaces"
import type { NavSurface } from "../../../root/shell/nav"
import { Navigate, ReadInfraSurfaces } from "../../../app-requests"
import { RetryInfraOverview } from "../../../queries/infra-overview"
import { CLOUDFLARE_ONLY, NOW, READINGS, settledInfra, WINDOW } from "./fixture-data"
import { overviewFixtureProps } from "./fixtures"
import { OverviewMessage as Msg, OverviewPageNoDeps } from "./OverviewPage"
import { SOURCE_IDS, type SourceId } from "./sources"
import { summarizeVercel } from "./summaries"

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

describe("infra overview", () => {
	it("probes the window's presence and reads no source until the org's sources are known", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("once presence answers only the org's sources are read, a connected provider with no data included", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a status still pending keeps the sources unknown until the shell's statuses settle", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(PENDING_INTEGRATIONS)
					s.loaded("presence", ["hosts"])
					assert.deepEqual(asked(s), [])
					s.props((props) => ({
						...props,
						context: {
							...props.context,
							infra: { ...settledInfra(CLOUDFLARE_ONLY), remembered: null },
						},
					}))
					assert.deepEqual(asked(s), ["hosts", "cloudflare"])
					keep(s, ["hosts", "cloudflare"])
				}),
			),
		).resolves.toBeUndefined())

	it("the remembered sources are read on entry, before the probe answers", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(PENDING_INTEGRATIONS, ["hosts", "k8sPods"])
					assert.deepEqual(asked(s), ["hosts", "kubernetes"])
					keep(s, ["presence", "hosts", "kubernetes"])
				}),
			),
		).resolves.toBeUndefined())

	it("a failed probe with no remembered set shows every source rather than hiding one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loadFailed("presence", failure)
					assert.deepEqual(asked(s), SOURCE_IDS)
					keep(s, SOURCE_IDS)
				}),
			),
		).resolves.toBeUndefined())

	it("a source that answered with nothing readable is an error row, not an all-clear", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("presence", ["hosts"])
					s.loaded("hosts", READINGS.hosts)
					s.expect(Locator.text("web-1 at 97% CPU", { exact: false })).toHaveCount(0)
					s.loaded("cloudflare", { summary: null })
					s.expect(
						Locator.text("Couldn't check this source. Its page shows the error."),
					).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /web-1 at 97% CPU/ })).toHaveAttribute(
						"href",
						"/infra/hosts/web-1",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("every source failing for one reason shows it once; Try again reads the sources again", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a connected Vercel team is read, and a project serving 5xx is a finding that opens its page", () =>
		expect(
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
						"/infra/vercel/prj_api",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Install a collector opens the install modal and the modal closes it; a picked range navigates", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(OverviewPageNoDeps, overviewFixtureProps("org_acme", {}))
					s.expectHas(ReadInfraSurfaces).resolve(ReadInfraSurfaces, Component.noop)
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					s.loaded("presence", [])
					s.keepPending("cloudflare")
					s.send(Msg.ClickedOpenInstall())
					assert.isTrue(s.model.isInstallOpen)
					s.send(Msg.ClosedInstall())
					assert.isFalse(s.model.isInstallOpen)
					s.send(
						Msg.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "6h" },
						}),
					).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
