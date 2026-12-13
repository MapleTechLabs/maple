// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { CostServiceLinkListResponse } from "@maple/domain/http"
import { CostServiceLinkId } from "@maple/primitives"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Combobox } from "@maple/views/kit/Combobox"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { fleetDeployment } from "../../../../lab/deployments-fixture"
import { costFixtureProps } from "../fixtures"
import { nativeStateOf } from "../native-states"
import { COST_STATES } from "../states"
import { RefreshCostAfterLink, RetryCostReads } from "../../../../queries/cost-page"
import { ShowToast } from "../../../../app-requests"
import { breakdown, button, given, link, run, sources, table, text, NOW } from "../scene"
import { LinkDialogEvents, LinkDialogNoDeps, PutCostServiceLink, RemoveCostServiceLink } from "./LinkDialog"
import type { LinkTarget } from "./target"

const SERVICE = "cost-link-service-service"
const alert = HtmlLocator.role("alert")

const LINKS = Schema.decodeSync(CostServiceLinkListResponse)({
	links: [
		{
			id: "0190f2b3-0000-4000-8000-000000000001",
			match: "resource",
			value: "example-web",
			serviceName: "storefront",
			updatedAt: NOW,
		},
	],
})

const VERCEL = sources([
	{
		id: "0190f2b3-0000-7000-8000-00000000c063",
		provider: "vercel",
		connectionRef: "0190f2b3-0000-7000-8000-00000000a063",
		accountId: "team_1",
		status: "ok",
		watermarkDate: "2026-11-09",
		backfillDate: "2025-10-01",
		historyComplete: true,
		lastSyncedAt: NOW - 3_600_000,
		lastError: null,
		lastErrorReason: null,
		requestsThisMonth: 0,
	},
])

/** Three resources, one of them linked. */
const RESOURCE_ROWS = {
	...breakdown,
	rows: [
		{ key: "example-web", cost: 30, previousCost: 25 },
		{ key: "example-docs", cost: 20, previousCost: 15 },
		{ key: "", cost: 10, previousCost: 10 },
	],
}

const DOCS_TARGET: LinkTarget = {
	match: "resource",
	value: "example-docs",
	label: "example-docs",
	link: null,
}
const WEB_TARGET: LinkTarget = {
	...DOCS_TARGET,
	value: "example-web",
	label: "example-web",
	link: LINKS.links[0] ?? null,
}

const dialog = (target: LinkTarget) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LinkDialogNoDeps, { orgId: "org_acme", open: true, target })
		s.loaded("services", ["docs-site", "storefront"])
		return s
	})

const typed = (s: Effect.Success<ReturnType<typeof dialog>>, value: string) =>
	s.childEmit(Combobox, SERVICE, { _tag: "ChangedInput", value })

describe("the link dialog", () => {
	it.each(["link-service", "link-saving", "link-failed"])(
		"keeps the deployment owner suggestion in the %s lab state",
		async (name) => {
			const [, state] = Option.getOrThrow(Arr.findFirst(COST_STATES, ([item]) => item === name))
			const { answers, seed, step } = nativeStateOf(state)
			const { context } = costFixtureProps(answers)
			expect(context.canReadDeployments).toBe(true)
			await run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LinkDialogNoDeps, {
						orgId: context.orgId,
						canReadDeployments: context.canReadDeployments,
						open: seed.linkOpen ?? false,
						target: seed.linkTarget ?? null,
					})
					if (step?._tag === "Link")
						s.given({ draft: "another-service", write: step.write, error: step.error })
					s.loaded("services", ["fleet-web"]).loaded("topology", [fleetDeployment(NOW)])
					s.expect(button("Use fleet-web from deployment wiring")).toExist()
				}),
			)
		},
	)

	it("saving sends the link for the row, and tells the page what changed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* dialog(DOCS_TARGET)
					s.expect(text("Link example-docs to a service")).toExist()
					// Nothing named yet: nothing to save.
					s.expect(button("Link")).toHaveAttribute("disabled")
					typed(s, "docs-site")
					s.click(button("Link")).expectExact(PutCostServiceLink)
					expect(s.pending[0]?.command.args).toEqual({
						match: "resource",
						value: "example-docs",
						serviceName: "docs-site",
					})
					s.resolve(PutCostServiceLink, {
						_tag: "SucceededSave",
						link: {
							id: Schema.decodeSync(CostServiceLinkId)("0190f2b3-0000-4000-8000-000000000002"),
							match: "resource",
							value: "example-docs",
							serviceName: "docs-site",
							updatedAt: NOW,
						},
					})
					s.emitted(LinkDialogEvents.ChangedLinks({ toast: "example-docs linked to docs-site" }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused save stays open and says why; closing waits for a write in flight", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* dialog(DOCS_TARGET)
					typed(s, "x")
					s.click(button("Link")).expectExact(PutCostServiceLink)
					s.resolve(PutCostServiceLink, {
						_tag: "FailedWrite",
						failure: {
							...toLoadFailure("refused"),
							message: "An organization can hold at most 500 service links.",
						},
					})
					s.expect(alert).toHaveText("An organization can hold at most 500 service links.")
					// The write answered: the same click asks again.
					s.expect(button("Link")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the service already linked cannot be saved again, and the link can be removed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* dialog(WEB_TARGET)
					s.expect(text("Change the service of example-web")).toExist()
					s.expect(button("Save")).toHaveAttribute("disabled")
					s.click(button("Remove link")).expectExact(RemoveCostServiceLink)
					s.resolve(RemoveCostServiceLink, { _tag: "SucceededRemove" })
					s.emitted(LinkDialogEvents.ChangedLinks({ toast: "example-web is no longer linked" }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a name longer than a link takes cannot be saved, and the field says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* dialog(DOCS_TARGET)
					typed(s, Str.repeat(121)("s"))
					s.expect(text("A service name is at most 120 bytes long.")).toExist()
					s.expect(button("Link")).toHaveAttribute("disabled")
					typed(s, Str.repeat(120)("s"))
					s.expect(button("Link")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed read of the service names still takes any name", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(LinkDialogNoDeps, {
						orgId: "org_acme",
						open: true,
						target: DOCS_TARGET,
					})
					s.loadFailed("services", toLoadFailure("unread"))
					typed(s, "docs-site")
					s.click(button("Link")).expectExact(PutCostServiceLink)
					s.resolve(PutCostServiceLink, {
						_tag: "FailedWrite",
						failure: toLoadFailure("unreachable"),
					})
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("linking cost to a service, on the page", () => {
	it("grouped by resource, an unlinked row offers a link, a linked one names its service, a nameless one neither", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "resource" },
						sources: VERCEL,
						breakdown: RESOURCE_ROWS,
						links: LINKS,
					})
					s.expect(text("Service", true)).toExist()
					s.expect(button("Change the service of example-web: storefront")).toExist()
					// example-docs is the only row with a link to make: "No resource" has no key to match.
					s.expect(button("Link No resource to a service")).toBeAbsent()
					s.click(button("Link example-docs to a service")).expectNone()
					s.childEmit(
						LinkDialogNoDeps,
						"link-1",
						LinkDialogEvents.ChangedLinks({ toast: "example-docs linked to docs-site" }),
					)
					// The links and the cost by service are read again.
					s.expectExact(ShowToast, RefreshCostAfterLink)
					s.resolve(ShowToast, Component.noop).resolve(RefreshCostAfterLink, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a viewer who cannot manage sources sees the service, and no link to make", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "resource" },
						sources: VERCEL,
						breakdown: RESOURCE_ROWS,
						links: LINKS,
						grants: ["telemetry:read"],
					})
					s.expect(text("storefront")).toExist()
					s.expect(button("Change the service of example-web: storefront")).toBeAbsent()
					s.expect(button("Link example-docs to a service")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("grouped by service, the rows are the services and carry no link column", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "service" },
						sources: VERCEL,
						links: LINKS,
						breakdown: {
							...breakdown,
							rows: [
								{ key: "storefront", cost: 30, previousCost: 25 },
								{ key: "", cost: 30, previousCost: 25 },
							],
						},
					})
					s.expect(text("Cost by service")).toExist()
					s.expect(link(/storefront/)).toExist()
					s.expect(button("Link storefront to a service")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a link whose row is gone from the table stays listed, to change or remove", async () => {
		const gone = Schema.decodeSync(CostServiceLinkListResponse)({
			links: [
				...Schema.encodeSync(CostServiceLinkListResponse)(LINKS).links,
				{
					id: "0190f2b3-0000-4000-8000-000000000003",
					match: "resource",
					value: "retired-project",
					serviceName: "legacy-api",
					updatedAt: NOW,
				},
			],
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { groupBy: "region" }, sources: VERCEL, links: gone })
					s.expect(table("Service links")).toExist()
					s.expect(text("retired-project")).toExist()
					s.expect(button("Change the service of retired-project: legacy-api")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("while the links are unread the table claims no link, and Try again reads a failed read again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "resource" },
						sources: VERCEL,
						breakdown: RESOURCE_ROWS,
						links: null,
					})
					s.expect(text("Resource", true)).toExist()
					s.expect(button("Link example-docs to a service")).toBeAbsent()
					const failed = yield* given({
						search: { groupBy: "resource" },
						sources: VERCEL,
						breakdown: RESOURCE_ROWS,
						totals: toLoadFailure("unread"),
						links: toLoadFailure("unread"),
					})
					failed
						.click(HtmlLocator.role("button", { name: "Try again" }))
						.expectExact(RetryCostReads)
					failed.resolve(RetryCostReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
