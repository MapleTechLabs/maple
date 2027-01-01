import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { CostSourceId } from "@maple/primitives"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { RefreshCostAfterWrite } from "../../../queries/cost-page"
import { CredentialStepNoDeps } from "./add-source/CredentialStep"
import { withoutFilters } from "../shared/derive"
import { CostMessage as Msg, RemoveCostSource } from "./messages"
import {
	alertDialog,
	button,
	dialog,
	given,
	inside,
	isOn,
	keepDataReads,
	link,
	run,
	source,
	sources,
	text,
	timeseries,
} from "./scene"

const OPENROUTER_ID = Schema.decodeSync(CostSourceId)("0190f2b3-0000-7000-8000-00000000c060")

const OPENROUTER = source({
	id: "0190f2b3-0000-7000-8000-00000000c060",
	provider: "openrouter",
	accountId: "user_2openrouterAccount",
	backfillDate: "2026-10-13",
	requestsThisMonth: 0,
})

describe("cost page", () => {
	it("clearing the filters keeps the cumulative chart", () => {
		const cleared = withoutFilters({ chart: "cumulative", region: ["north-1"] })
		expect(cleared.chart).toBe("cumulative")
		expect(cleared.region).toBeUndefined()
	})

	it("while the sources read runs, the page draws its own frame: toolbar, chart title, table headers", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: null })
					s.expect(text("Group by")).toExist()
					s.expect(text("Cost by cloud service")).toExist()
					s.expect(text("Cloud service", true)).toExist()
					s.expect(text("Previous period", true)).toExist()
					s.expect(text("No cost source yet")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// can return to Daily when a cumulative window has no cost
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						timeseries: { ...timeseries, series: [], estimatedFrom: null },
						search: { chart: "cumulative" },
					})
					s.expect(text("No cost in this window"))
						.toExist()
						.expect(button("Cumulative"))
						.toHaveAttribute("aria-pressed", "true")
						.click(button("Daily"))
						.expectExact(Navigate.make({ url: "/cost", isReplace: true }))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// an org with no cost source gets the connect on-ramp and no warehouse read
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([]) })
					expect([
						isOn(s, "totals"),
						isOn(s, "timeseries"),
						isOn(s, "breakdown"),
						isOn(s, "facets"),
					]).toEqual([false, false, false, false])
					s.expect(text("No cost source yet")).toExist()
					// Free while in beta, said before anything is connected.
					s.expect(text("Free during the beta")).toExist()
					s.expect(button("Add a cost source")).toExist()
					s.expect(link("Read the docs")).toHaveAttribute(
						"href",
						"https://maple.dev/docs/cost/overview",
					)
					s.expect(text("Group by")).toBeAbsent()
					s.expect(text("Sources", true)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// adding a source offers AWS through its connect flow, OpenRouter through a key form and Vercel through its team
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([]) })
					s.click(button("Add a cost source")).expectNone()
					s.expect(inside(dialog, text("Add a cost source"))).toExist()
					s.expect(link(/^AWS/)).toHaveAttribute("href", "/sources/new?integration=aws")
					s.expect(text("AWS bills USD\u00a00.01 for each request Maple makes")).toExist()
					s.expect(
						text(
							"OpenRouter, GitHub, Vercel, Cloudflare, PlanetScale, Anthropic, OpenAI and Morph requests are free",
						),
					).toExist()
					s.expect(button(/^Vercel/)).toExist()
					// An account already connected turns its Cost module on from the AWS integration.
					s.expect(link("Turn on Cost for an AWS account that is connected")).toHaveAttribute(
						"href",
						"/integrations?integration=aws",
					)
					s.expect(text("Management key")).toBeAbsent()
					// OpenRouter opens its key form, a step of its own.
					s.click(button(/^OpenRouter/)).expectNone()
					s.expect(inside(dialog, text("Add a cost source"))).toBeAbsent()
					s.childEmit(CredentialStepNoDeps, "openrouter-2", { _tag: "ClickedBack" })
					s.expect(inside(dialog, text("Add a cost source"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an OpenRouter source is named by its account, bills no requests and can be replaced or removed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([source(), OPENROUTER]) })
					s.expect(text("OpenRouter", true)).toExist()
					s.expect(text("user_2openrouterAccount")).toExist()
					// Request billing is AWS's: one line for the AWS source, none for OpenRouter.
					s.expect(text("86 provider requests this month (USD 0.86)")).toExist()
					s.expect(text(" 0 provider requests")).toBeAbsent()
					s.expect(link("Manage AWS connection")).toHaveAttribute(
						"href",
						"/integrations?integration=aws",
					)
					s.expect(button("Replace OpenRouter key")).toExist()
					// The providers list a source that exists as added, its card disabled.
					s.click(button("Add source")).expectNone()
					s.expect(text("Added", true)).toExist()
					s.expect(button(/^OpenRouter/)).toHaveAttribute("disabled")

					s.click(button("Remove OpenRouter source")).expectNone()
					s.expect(inside(alertDialog, text("Remove the OpenRouter source?"))).toExist()
					s.click(inside(alertDialog, button("Remove source"))).expectExact(RemoveCostSource)
					s.resolve(RemoveCostSource, Msg.SucceededRemove({ sourceId: OPENROUTER_ID })).expectExact(
						ShowToast,
						RefreshCostAfterWrite,
					)
					s.resolve(ShowToast, Component.noop).resolve(RefreshCostAfterWrite, Component.noop)
					// The cost on show included the removed source's: it leaves with the row, while the reads run.
					s.expect(text("$1,200.00")).toBeAbsent()
					keepDataReads(s)
					// The removed source's row is gone at once, and adding waits for the list read after the write.
					s.expect(text("user_2openrouterAccount")).toBeAbsent()
					s.expect(button("Replace OpenRouter key")).toBeAbsent()
					s.expect(button("Add source")).toHaveAttribute("disabled")
					// That read failing brings no action back on the removed source.
					s.loadFailed("sources", toLoadFailure("unreachable"))
					s.expect(button("Add source")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
