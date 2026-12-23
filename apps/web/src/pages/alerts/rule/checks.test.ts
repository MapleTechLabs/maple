// The rule page's checks panel under a status filter: the loaded page holds every status, so the
// filter reads on for the ones it asks for, and the table says when there are none.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { expect, it } from "vitest"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { NOW, ORG, incidentRow, ruleId, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { ShowToast } from "../../../app-requests"
import { RULE_CHECKS, rulePage, rulePreview } from "./fixture-wire"
import { fixtureWindow, ruleFixtureProps, ruleSeed } from "./fixtures"
import { LoadMoreChecks, RuleMessage } from "./messages"
import { RulePageNoDeps } from "./RulePage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })

const fixture = ruleFixtureProps(ORG, {})
/** No session to read: every permission, as in self-hosted mode. */
const PROPS = { ...fixture, context: { ...fixture.context, requiresSession: false } }

const healthy = Arr.filter(RULE_CHECKS, (check) => check.status === "healthy")
const reads = {
	window: { window: fixtureWindow({}), nowMs: NOW },
	rules: rows([ruleRow(2)]),
	incidents: rows([incidentRow({ rule_id: ruleId(2) })]),
	states: [stateRow(2)],
	destinations: [],
	themeColors: {},
	silences: [],
	deliveries: [],
	checks: rulePage(healthy, "cursor-2"),
	preview: { ...rulePreview(), series: [] },
}

const MOUNT_CHART = MountChart({
	chartId: "alert-rule-chart",
	ariaLabel: "Alert signal",
	renderer: "canvas",
	reportPlot: false,
})

it("a status filter reads past the loaded page for its checks", () =>
	run(
		Effect.gen(function* () {
			const s = yield* Story.make(RulePageNoDeps, PROPS)
			s.given(ruleSeed({}), reads).keepPending("chartRuntime")
			s.send(RuleMessage.ClickedCheckStatusFilter({ filter: "breached" })).expectExact(LoadMoreChecks)
			const args = Option.getOrUndefined(
				Arr.findFirst(s.pending, (pending) => pending.command.name === LoadMoreChecks.key),
			)?.command.args
			expect(args).toMatchObject({
				status: "breached",
				cursor: "cursor-2",
				generation: s.model.checksGeneration,
			})
			s.resolve(
				LoadMoreChecks,
				RuleMessage.CompletedLoadMoreChecks({
					generation: s.model.checksGeneration,
					page: { checks: [], nextCursor: null },
				}),
			)
			expect(s.model.isLoadingMoreChecks).toBe(false)
			s.send(RuleMessage.ClickedCheckStatusFilter({ filter: "all" }))
			expect(s.pending).toEqual([])
		}),
	))

it("a kept status filter reads on in the next window too", () =>
	run(
		Effect.gen(function* () {
			const s = yield* Story.make(RulePageNoDeps, PROPS)
			s.given({ ...ruleSeed({}), checkStatusFilter: "breached" }, reads).keepPending("chartRuntime")
			s.loaded("checks", rulePage(healthy, "cursor-3")).expectExact(LoadMoreChecks)
			const args = Option.getOrUndefined(
				Arr.findFirst(s.pending, (pending) => pending.command.name === LoadMoreChecks.key),
			)?.command.args
			expect(args).toMatchObject({ status: "breached", cursor: "cursor-3" })
			// A failed read is not asked again on its own.
			s.resolve(
				LoadMoreChecks,
				RuleMessage.CompletedLoadMoreChecks({ generation: s.model.checksGeneration, page: null }),
			).expectExact(ShowToast)
			s.resolve(ShowToast, Component.noop)
			expect(s.pending).toEqual([])
		}),
	))

it("the table does not say a window has none while pages are left to read", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(RulePageNoDeps, PROPS)
				s.given({ ...ruleSeed({}), checkStatusFilter: "breached" }, reads)
				s.loaded("chartRuntime", {})
				s.expectMount(MOUNT_CHART).expectMount(MirrorTooltipBody({}))
				s.expect(Locator.text("No breached checks loaded yet")).toExist()
				s.expect(Locator.text("No breached checks in this window")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("the caption counts nothing while the picked status is still being read", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(RulePageNoDeps, PROPS)
				s.given({ ...ruleSeed({}), checkStatusFilter: "breached", isLoadingMoreChecks: true }, reads)
				s.loaded("chartRuntime", {})
				s.expectMount(MOUNT_CHART).expectMount(MirrorTooltipBody({}))
				s.expect(Locator.text("Loading breached checks…")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("the table says when no check in the window has the picked status", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(RulePageNoDeps, PROPS)
				s.given(
					{ ...ruleSeed({}), checkStatusFilter: "breached" },
					{ ...reads, checks: rulePage(healthy) },
				)
				s.loaded("chartRuntime", {})
				s.expectMount(MOUNT_CHART).expectMount(MirrorTooltipBody({}))
				s.expect(Locator.text("No breached checks in this window")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})
