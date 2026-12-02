// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Dependencies scene tests, on the Effect UI page (part 3): 300 repositories, the
// switcher's scope, Scan now and its polling.
import { DependencyScanPersistenceError } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	largeOrgOf,
	neverScannedOf,
	noFindings,
	PAYMENTS_ID,
	repositoriesOf,
	rescannedOf,
} from "../../../../lab/security-dependencies-fixture"
import { AppRoute, hrefOf } from "../../../../route"
import { Navigate, ShowToast } from "../../../app-requests"
import {
	PollDependencyRepositories,
	RefreshDependencyFindings,
	ScanRepository,
} from "../../../queries/security-dependencies"
import { DependenciesMessage as Msg } from "./messages"
import { argsOf, button, link, navigated, NOW, run, scene, story, text } from "./story-helpers"

const matrix = HtmlLocator.role("table", { name: "Vulnerable packages by repository" })
const large = largeOrgOf(NOW, 300)
const PAYMENTS = { repo: PAYMENTS_ID }

describe("security dependencies: scale and scope", () => {
	it("at 300 repositories an opened package lists a page of them, then every one", () =>
		scene({ ...large, seed: { expandedPackages: ["npm/axios"] } }, (s) => {
			s.expect(Locator.inside(matrix, button(/^Show all \d+ repositories$/))).toExist()
			s.click(Locator.inside(matrix, button(/^Show all \d+ repositories$/)))
			s.expect(Locator.inside(matrix, button(/^Show all/))).toBeAbsent()
		}))

	it("at 300 repositories the tables render a page at a time", () =>
		scene({ ...large, search: { view: "repositories" } }, (s) => {
			s.expect(text("Showing 100 of 300 repositories")).toExist()
			s.click(button("Load more"))
			s.expect(text("Showing 200 of 300 repositories")).toExist()
		}))

	it("an empty upgrade plan does not call an unread repository clean", async () => {
		await scene({ repositories: neverScannedOf(NOW), findings: noFindings, search: PAYMENTS }, (s) => {
			s.expect(text("Not scanned yet, so there is nothing to plan.")).toExist()
			s.expect(text("No open advisories in this repository's latest scan")).toBeAbsent()
		})
		// The fixture's payments scan could not read one lockfile.
		await scene({ findings: noFindings, search: PAYMENTS }, (s) =>
			s.expect(text("No open advisories in what the latest scan could read")).toExist(),
		)
	})

	it("the switcher reads the focused repository, even before any scan", () =>
		scene({ repositories: neverScannedOf(NOW), findings: noFindings, search: PAYMENTS }, (s) =>
			s
				.expect(HtmlLocator.role("combobox", { name: "Repository" }))
				.toHaveValue("acme/payments-api"),
		))

	it("re-picking the focused repository does not navigate again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story({ search: PAYMENTS })
				s.send(Msg.PickedScope({ label: "acme/payments-api" }))
				expect(s.pending).toEqual([])
			}),
		))

	it("a repo in the URL that is not connected shows every repository and leaves the URL", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* story({ search: { repo: "gone" } })
				s.subscription('unknown-repository:"gone"', Msg.FoundUnknownRepository()).expectExact(
					Navigate,
				)
				expect(navigated(s)).toEqual({
					url: hrefOf(AppRoute.SecurityDependencies({ search: {} })),
					isReplace: true,
				})
			}),
		)
		await scene({ search: { repo: "gone" } }, (page) => {
			page.expect(text("Upgrade plan")).toBeAbsent()
			page.expect(text("tokio")).toExist()
			page.expect(text("axios")).toExist()
		})
	})
})
