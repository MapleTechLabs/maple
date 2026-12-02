// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Every write on the Cost page against the permission it needs: `integrations:manage` adds,
// replaces and removes sources and links rows to services; `slos:manage` sets budgets.
import { HtmlLocator } from "@effect/ui/html/testing"
import { CostServiceLinkListResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { breakdown, button, given, link, NOW, run, source, sources } from "./scene"

const INTEGRATIONS_DENIAL = HtmlLocator.role("group", {
	name: Policy.denialFor("integrations:manage").message,
})
/** A custom role that holds Manage integrations and nothing else. */
const INTEGRATIONS_ONLY = Policy.grantsOf(["org:custom"], ["integrations:manage", "telemetry:read"])
/** A custom role that holds Manage SLOs and budgets and nothing else. */
const SLOS_ONLY = Policy.grantsOf(["org:custom"], ["slos:manage", "telemetry:read"])
const VIEWER = Policy.grantsOf(["org:member"])

const OPENROUTER = source({
	id: "0190f2b3-0000-7000-8000-00000000c060",
	provider: "openrouter",
	accountId: "user_2openrouterAccount",
	requestsThisMonth: 0,
})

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

/** Grouped by resource, so the rows carry their link actions, with an OpenRouter source to replace. */
const page = (grants: ReadonlyArray<Policy.Permission>) =>
	given({
		search: { groupBy: "resource" },
		sources: sources([source(), OPENROUTER]),
		links: LINKS,
		breakdown: {
			...breakdown,
			rows: [
				{ key: "example-web", cost: 30, previousCost: 25 },
				{ key: "example-docs", cost: 20, previousCost: 15 },
			],
		},
		grants,
	})

describe("cost page grants", () => {
	it("whoever manages integrations adds, replaces and removes sources, and links rows to services", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page(INTEGRATIONS_ONLY)
					s.expect(button("Add source")).toHaveAttribute("disabled", false)
					s.expect(button("Replace OpenRouter key")).toHaveAttribute("disabled", false)
					s.expect(button("Remove OpenRouter source")).toHaveAttribute("disabled", false)
					s.expect(link("Manage AWS connection")).toExist()
					s.expect(button("Link example-docs to a service")).toExist()
					s.expect(button("Change the service of example-web: storefront")).toExist()
					s.expect(INTEGRATIONS_DENIAL).toBeAbsent()
					// Budgets are another permission's.
					s.expect(button(/^Set budget/)).toHaveAttribute("disabled")
					const onramp = yield* given({ sources: sources([]), grants: INTEGRATIONS_ONLY })
					onramp.expect(button("Add a cost source")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("whoever manages budgets sets one, and is offered no source or link write", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page(SLOS_ONLY)
					s.expect(link("Set budget")).toHaveAttribute("href", "/cost/budgets/new")
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.expect(button("Replace OpenRouter key")).toHaveAttribute("disabled")
					s.expect(button("Remove OpenRouter source")).toHaveAttribute("disabled")
					s.expect(button("Link example-docs to a service")).toBeAbsent()
					s.expect(button("Change the service of example-web: storefront")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member reads every source and link, with each write locked and who can make it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page(VIEWER)
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.expect(button("Replace OpenRouter key")).toHaveAttribute("disabled")
					s.expect(button("Remove OpenRouter source")).toHaveAttribute("disabled")
					s.expect(button(/^Set budget/)).toHaveAttribute("disabled")
					// Add source, Replace, Remove and Manage: each locked with the denial as its name.
					s.expect(INTEGRATIONS_DENIAL).toHaveCount(4)
					// The service a row counts toward shows; there is no link to make.
					s.expect(button("Link example-docs to a service")).toBeAbsent()
					s.expect(button("Change the service of example-web: storefront")).toBeAbsent()
					const onramp = yield* given({ sources: sources([]), grants: VIEWER })
					onramp.expect(button("Add a cost source")).toHaveAttribute("disabled")
					onramp.expect(INTEGRATIONS_DENIAL).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("self-hosted has no session and holds every permission", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([OPENROUTER]), grants: "self-hosted" })
					s.expect(button("Add source")).toHaveAttribute("disabled", false)
					s.expect(button("Replace OpenRouter key")).toHaveAttribute("disabled", false)
					s.expect(link("Set budget")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("before the session answers the page offers no write and says no one is denied", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([OPENROUTER]), grants: null })
					s.expect(button("Add source")).toBeAbsent()
					s.expect(button("Replace OpenRouter key")).toBeAbsent()
					s.expect(link(/^Set budget/)).toBeAbsent()
					s.expect(INTEGRATIONS_DENIAL).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
