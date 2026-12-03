// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { CostSourcesResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { VcsInstallationId } from "@maple/domain/vcs"
import { CostSourceId } from "@maple/primitives"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { RefreshCostAfterWrite } from "../../../queries/cost-page"
import { CompleteCostReloadSpin, CostMessage as Msg, removalCallOf, RemoveCostSource } from "./messages"
import {
	alertDialog,
	breakdown,
	button,
	ENGINEER,
	given,
	inside,
	keepDataReads,
	link,
	MEMBER,
	NOW,
	run,
	source,
	sources,
	text,
	WINDOW,
} from "./scene"

const GITHUB_SOURCE = Schema.decodeSync(CostSourceId)("0190f2b3-0000-7000-8000-00000000c061")
const GITHUB_ORG = Schema.decodeSync(VcsInstallationId)("0190f2b3-0000-4000-8000-00000000e061")

const GITHUB = source({
	id: GITHUB_SOURCE,
	provider: "github",
	connectionRef: GITHUB_ORG,
	accountId: "example-org",
	backfillDate: "2026-08-01",
	requestsThisMonth: 0,
})
const OPENROUTER = source({
	id: "0190f2b3-0000-7000-8000-00000000c060",
	provider: "openrouter",
	accountId: "user_2openrouterAccount",
})

const DENIAL = Policy.denialFor("integrations:manage").message
const group = (name: string) => HtmlLocator.role("group", { name })

const decodeSource = (wire: ReturnType<typeof source>) =>
	Schema.decodeSync(CostSourcesResponse)({ sources: [wire] }).sources[0]

describe("the cost page's sources", () => {
	it("a GitHub source is named by its organization, bills no requests and can only be removed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([source(), GITHUB]) })
					s.expect(text("GitHub", true)).toExist()
					s.expect(text("example-org")).toExist()
					s.expect(text(" 0 provider requests")).toBeAbsent()
					// It reads through the GitHub connection: there is no key to replace.
					s.expect(button(/^Replace/)).toBeAbsent()
					s.click(button("Remove GitHub source")).expectNone()
					s.expect(inside(alertDialog, text("Remove the GitHub source?"))).toExist()
					s.expect(text("stops reading the billed usage of example-org")).toExist()
					s.expect(text("no key is deleted")).toExist()
					s.expect(text("brings back this month and the three before it")).toExist()
					s.click(inside(alertDialog, button("Remove source"))).expectExact(RemoveCostSource)
					s.resolve(RemoveCostSource, Msg.SucceededRemove({ sourceId: GITHUB_SOURCE })).expectExact(
						ShowToast,
						RefreshCostAfterWrite,
					)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "success",
						title: "GitHub removed",
					})
					s.resolve(ShowToast, Component.noop).resolve(RefreshCostAfterWrite, Component.noop)
					keepDataReads(s)
					// Its row is gone at once, and the AWS source stays.
					s.expect(text("example-org")).toBeAbsent()
					s.expect(text("123456789012")).toExist()
					s.loaded("sources", sources([source()]))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("removing calls the source's own API: its installation, its credential, its export, or nothing for AWS", () => {
		const call = (wire: ReturnType<typeof source>) =>
			Option.getOrNull(Option.flatMap(Option.fromNullishOr(decodeSource(wire)), removalCallOf))
		expect(call(GITHUB)).toEqual({ _tag: "Github", installationId: GITHUB_ORG })
		expect(call(OPENROUTER)).toEqual({ _tag: "Credential", provider: "openrouter" })
		expect(call(source({ provider: "gcp", connectionRef: "export_1" }))).toEqual({
			_tag: "Gcp",
			exportId: "export_1",
		})
		expect(call(source({ provider: "vercel" }))).toEqual({ _tag: "Vercel" })
		expect(call(source({ provider: "planetscale" }))).toEqual({ _tag: "PlanetScale" })
		// An AWS source leaves with its connection's Cost module, on the integration's page.
		expect(call(source())).toBeNull()
	})

	it("a removal that fails keeps the row and says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([source(), GITHUB]) })
					s.click(button("Remove GitHub source")).expectNone()
					s.click(inside(alertDialog, button("Remove source"))).expectExact(RemoveCostSource)
					s.resolve(
						RemoveCostSource,
						Msg.FailedRemove({ failure: toLoadFailure("unreachable") }),
					).expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't remove the source",
					})
					s.resolve(ShowToast, Component.noop)
					s.expect(text("example-org")).toExist()
					s.expect(button("Add source")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member who may not manage integrations sees every source action locked, with who can", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([source(), OPENROUTER]), grants: [] })
					// The sources still show how their sync is doing.
					s.expect(text("user_2openrouterAccount")).toExist()
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.expect(button(/^Replace/)).toHaveAttribute("disabled")
					s.expect(button("Remove OpenRouter source")).toHaveAttribute("disabled")
					s.expect(link(/^Manage/)).toBeAbsent()
					s.expect(group(DENIAL)).toHaveCount(4)

					const onramp = yield* given({ sources: sources([]), grants: [] })
					onramp.expect(text("No cost source yet")).toExist()
					onramp.expect(text(DENIAL)).toExist()
					onramp.expect(button("Add a cost source")).toHaveAttribute("disabled")

					// Before the viewer's roles are known the page neither offers the button nor says who can add.
					const unread = yield* given({ sources: sources([]), grants: null })
					unread.expect(text("No cost source yet")).toExist()
					unread.expect(text(DENIAL)).toBeAbsent()
					unread.expect(button("Add a cost source")).toBeAbsent()
					// A later answer decides.
					unread.loaded("grants", ENGINEER)
					unread.expect(button("Add a cost source")).toExist()

					// An engineer is offered them.
					const engineer = yield* given({ sources: sources([OPENROUTER]), grants: ENGINEER })
					engineer.expect(button("Add source")).toExist()
					engineer.expect(button("Replace OpenRouter key")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	// A budget is an alert rule: the link is for who manages alerts, and carries what is on screen.
	it("Set budget opens the budget editor on the page's filters, for who manages alerts", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: ENGINEER })
					s.expect(link("Set budget")).toHaveAttribute("href", "/cost/budgets/new")
					const filtered = yield* given({
						search: { provider: ["aws"], region: ["eu-west-1"] },
						grants: ENGINEER,
					})
					filtered
						.expect(link("Set budget for this view"))
						.toHaveAttribute(
							"href",
							"/cost/budgets/new?provider=%5B%22aws%22%5D&region=%5B%22eu-west-1%22%5D",
						)
					const member = yield* given({ grants: MEMBER })
					member.expect(link(/^Set budget/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a PlanetScale account's row reads by its organization and breaks down into its databases", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "account" },
						sources: sources([
							source(),
							source({
								id: "0190f2b3-0000-7000-8000-00000000c065",
								provider: "planetscale",
								connectionRef: "0190f2b3-0000-7000-8000-00000000a064",
								accountId: "acme",
								requestsThisMonth: 0,
							}),
						]),
						breakdown: {
							...breakdown,
							rows: [
								{ key: "123456789012", cost: 900, previousCost: 600 },
								{ key: "acme", cost: 310, previousCost: 300 },
							],
						},
					})
					// The organization is the account, named with what bills it, as the AWS row beside it is.
					s.expect(link("PlanetScale acme")).toHaveAttribute(
						"href",
						"/cost?groupBy=cloud_service&account=%5B%22acme%22%5D",
					)
					s.expect(link("AWS 123456789012")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("sources that have not synced yet say when the first sync runs, list themselves, and Reload reads them again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						sources: sources([
							source({
								status: "pending",
								watermarkDate: null,
								backfillDate: null,
								historyComplete: false,
								lastSyncedAt: null,
								requestsThisMonth: 0,
							}),
						]),
					})
					s.expect(text("Waiting for the first sync")).toExist()
					s.expect(text("The first sync runs within a few minutes")).toExist()
					s.expect(text("123456789012")).toExist()
					s.expect(text("Waiting for first sync")).toExist()
					s.expect(text("Group by")).toBeAbsent()
					// The first sync lands while the page is open: the sources can be read again from here.
					s.click(button("Reload")).expectExact(RefreshCostAfterWrite, CompleteCostReloadSpin)
					s.resolve(RefreshCostAfterWrite, Component.noop)
					s.resolve(CompleteCostReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					// The window reads up to now.
					s.loaded("window", { window: WINDOW, nowMs: NOW })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a source held before its first pull is not called paused, and one the sync holds does not read as failing", async () => {
		const held = {
			status: "held",
			lastError: "This month's provider request budget is spent; pulls resume next month.",
			lastErrorReason: "budget",
		} as const
		await expect(
			run(
				Effect.gen(function* () {
					const before = yield* given({
						sources: sources([
							source({ ...held, watermarkDate: null, backfillDate: null, lastSyncedAt: null }),
						]),
					})
					before.expect(text("No cost read yet")).toExist()
					before.expect(text("The sync is on hold. The source below says why.")).toExist()
					before.expect(text("provider request budget is spent")).toExist()
					before.expect(text("Each source below is paused")).toBeAbsent()

					const after = yield* given({ sources: sources([source(held)]) })
					after.expect(text("On hold", true)).toExist()
					after
						.expect(
							text("This month's provider request budget is spent; pulls resume next month."),
						)
						.toExist()
					after.expect(text("Sync failing")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
