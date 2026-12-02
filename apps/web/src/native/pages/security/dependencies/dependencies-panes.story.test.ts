// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Dependencies scene tests, on the Effect UI page (part 2): the matrix, the
// repositories and advisories tabs, the status filter and the scope switcher.
import { DependencyFindingId } from "@maple/domain/dependency-scan"
import { type DependencyFindingView, VcsRepositoryId } from "@maple/domain/http"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	FINDING_IDS,
	findingsOf,
	PAYMENTS_ID,
	REPOSITORY_IDS,
	repositoriesOf,
} from "../../../../lab/security-dependencies-fixture"
import { AppRoute, hrefOf } from "../../../../route"
import type { SecurityDependenciesSearch } from "../../../../route/search"
import { Navigate } from "../../../app-requests"
import { DependenciesMessage as Msg } from "./messages"
import {
	ADVISORIES,
	link,
	matching,
	navigated,
	NOW,
	expectRun,
	expectScene,
	story,
	text,
} from "./story-helpers"

const href = (search: SecurityDependenciesSearch) => hrefOf(AppRoute.SecurityDependencies({ search }))
const matrix = HtmlLocator.role("table", { name: "Vulnerable packages by repository" })
const repositoriesTable = HtmlLocator.role("table", { name: "Repositories" })
const inMatrix = (locator: Locator.Locator) => Locator.inside(matrix, locator)

describe("security dependencies: every repository", () => {
	it("every repository reads as a matrix: a package per row, a dot where it is open, worst first", () =>
		expectScene({}, (s) => {
			// Both axios advisories are one dot, linked to the repository's upgrade plan.
			s.expect(inMatrix(link(/^axios in acme\/payments-api, Critical, 2 advisories/))).toHaveAttribute(
				"href",
				href({ repo: PAYMENTS_ID }),
			)
			s.expect(inMatrix(link("acme/web"))).toHaveAttribute("href", href({ repo: REPOSITORY_IDS.web }))
			// The fix column is the highest version any lockfile needs.
			s.expect(inMatrix(text("1.12.0"))).toExist()
			s.expect(inMatrix(text("No fix yet"))).toExist()
			s.expect(inMatrix(text("lodash.template"))).toBeAbsent()
			s.expect(inMatrix(text("jsonwebtoken"))).toBeAbsent()
			s.expect(matching(/3 \/ 3 scanned/)).toExist()
			s.expect(text("+1 unrated")).toExist()
		}))

	it("every repository says how many scans could not read everything, and the Repositories tab says why", async () => {
		await expectScene({}, (s) => {
			s.expect(text("2 repositories could not be read in full.")).toExist()
			s.expect(link("See which")).toHaveAttribute("href", href({ view: "repositories" }))
		})
		await expectScene({ search: { view: "repositories" } }, (s) => {
			s.expect(
				Locator.inside(repositoriesTable, text("Line 212: expected a [[package]] table.")),
			).toExist()
			s.expect(Locator.inside(repositoriesTable, link("acme/payments-api"))).toHaveAttribute(
				"href",
				href({ repo: PAYMENTS_ID }),
			)
			// Two axios advisories are one bump.
			s.expect(Locator.inside(repositoriesTable, text("3 upgrades clear 4"))).toExist()
		})
	})

	it("a repository's pane names its lockfile problems", () =>
		expectScene({ search: { repo: PAYMENTS_ID } }, (s) =>
			s.expect(text("Line 212: expected a [[package]] table.")).toExist(),
		))

	it("the advisories tab lists open findings worst first, linked to OSV", () =>
		expectScene({ search: ADVISORIES }, (s) => {
			s.expect(link("CVE-2025-27152")).toHaveAttribute(
				"href",
				"https://osv.dev/vulnerability/GHSA-jr5f-v2jv-69x6",
			)
			// An advisory with no CVE alias shows its own id.
			s.expect(link("RUSTSEC-2025-0023")).toExist()
			s.expect(text("No fix yet")).toExist()
			s.expect(text("lodash.template")).toBeAbsent()
			s.expect(text("jsonwebtoken")).toBeAbsent()
		}))

	it("the status filter shows dismissed and fixed findings, and All shows every one", async () => {
		await expectRun(
			Effect.gen(function* () {
				const s = yield* story({ search: ADVISORIES })
				s.send(Msg.PickedStatus({ value: "dismissed" }))
				expect(s.model.statusFilter).toBe("dismissed")
			}),
		)
		await expectScene({ search: ADVISORIES, seed: { statusFilter: "dismissed" } }, (dismissed) => {
			dismissed.expect(text("lodash.template")).toExist()
			dismissed.expect(text("axios")).toBeAbsent()
		})
		await expectScene({ search: ADVISORIES, seed: { statusFilter: "all" } }, (all) => {
			all.expect(text("lodash.template")).toExist()
			all.expect(text("jsonwebtoken")).toExist()
			all.expect(text("axios")).toExist()
		})
	})

	it("picking a repository in the switcher opens it", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.PickedScope({ label: "acme/payments-api" })).expectExact(Navigate)
				expect(navigated(s)).toEqual({ url: href({ repo: PAYMENTS_ID }), isReplace: false })
			}),
		))

	it("the switcher keeps the advisories tab, and leaves the repositories tab for the upgrade plan", () =>
		expectRun(
			Effect.gen(function* () {
				const advisories = yield* story({ search: ADVISORIES })
				advisories.send(Msg.PickedScope({ label: "acme/payments-api" })).expectExact(Navigate)
				expect(navigated(advisories)).toEqual({
					url: href({ repo: PAYMENTS_ID, view: "advisories" }),
					isReplace: false,
				})
				const repositories = yield* story({ search: { view: "repositories" } })
				repositories.send(Msg.PickedScope({ label: "acme/payments-api" })).expectExact(Navigate)
				expect(navigated(repositories)).toEqual({
					url: href({ repo: PAYMENTS_ID }),
					isReplace: false,
				})
			}),
		))

	it("the matrix gives the riskiest repositories a column and counts every one", () => {
		// Eight more repositories, each with the critical axios advisory.
		const repositoryId = (index: number) =>
			Schema.decodeSync(VcsRepositoryId)(`00000000-0000-4000-8000-00000000000${index}`)
		const extra = Arr.flatMap(repositoriesOf(NOW).repositories.slice(0, 1), (base) =>
			Array.from({ length: 8 }, (_, index) => ({
				...base,
				id: repositoryId(index),
				fullName: `acme/extra-${index}`,
			})),
		)
		const findings = findingsOf(NOW)
		const axiosFindings = Arr.filter(findings.findings, (finding) => finding.id === FINDING_IDS.axios)
		const extraFindings = Arr.flatMap(axiosFindings, (axios) =>
			Arr.map(extra, (repository, index) => ({
				...axios,
				id: Schema.decodeSync(DependencyFindingId)(`${Str.repeat(31)("e")}${index}`),
				repositoryId: repository.id,
				repositoryFullName: repository.fullName,
			})),
		)
		const answers = {
			repositories: { repositories: [...repositoriesOf(NOW).repositories, ...extra] },
			findings: { ...findings, findings: [...findings.findings, ...extraFindings] },
		}
		return expectScene(answers, (s) => {
			// 11 affected repositories: 5 columns, and axios counted in all 9 that have it.
			s.expect(inMatrix(HtmlLocator.role("columnheader", { name: "Repos" }))).toExist()
			s.expect(inMatrix(text("9"))).toExist()
			s.expect(inMatrix(link("acme/cli"))).toBeAbsent()
			s.expect(inMatrix(link("acme/extra-7"))).toBeAbsent()
			s.click(inMatrix(HtmlLocator.role("button", { name: /axios/ })))
			// Opened, the row names every repository it is open in, counted ones included.
			s.expect(inMatrix(link("acme/extra-7"))).toHaveAttribute("href", href({ repo: repositoryId(7) }))
			s.expect(inMatrix(text("1.7.4 → 1.12.0"))).toExist()
		})
	})
})

const plan = HtmlLocator.role("table", { name: "Upgrade plan for acme/payments-api" })
const inPlan = (locator: Locator.Locator) => Locator.inside(plan, locator)
const PAYMENTS: SecurityDependenciesSearch = { repo: PAYMENTS_ID }

/** The fixture's findings with copies of the critical axios one, changed by `f`, ahead of them. */
const withAxiosCopies = (f: (axios: DependencyFindingView) => Partial<DependencyFindingView>) => {
	const findings = findingsOf(NOW)
	const copies = Arr.flatMap(findings.findings, (finding) =>
		finding.id === FINDING_IDS.axios ? [{ ...finding, ...f(finding) }] : [],
	)
	return { ...findings, findings: [...copies, ...findings.findings] }
}

describe("security dependencies: one repository", () => {
	it("a focused repository shows its upgrade plan and only its findings", () =>
		expectScene({ search: PAYMENTS }, (s) => {
			s.expect(text("3 upgrades clear 4 of 4 open advisories.")).toExist()
			// The bump goes to the higher of the two fixed versions and clears both.
			s.expect(inPlan(text("1.12.0"))).toExist()
			s.expect(inPlan(text("1.8.2"))).toBeAbsent()
			s.expect(inPlan(text("2 advisories"))).toExist()
			s.expect(link(/Upgrade plan/)).toHaveAttribute("aria-current", "page")
			s.expect(text("tokio")).toBeAbsent()
		}))

	it("the plan bumps to the highest fix any lockfile needs for one advisory", () =>
		expectScene(
			{
				// The critical axios advisory again, in a lockfile whose line is fixed later.
				findings: withAxiosCopies(() => ({
					id: FINDING_IDS.jwt,
					lockfilePath: "apps/admin/pnpm-lock.yaml",
					fixedIn: "1.13.0",
				})),
				search: PAYMENTS,
			},
			(s) => {
				s.expect(inPlan(text("1.13.0"))).toExist()
				s.expect(inPlan(text("2 advisories"))).toExist()
			},
		))

	it("the plan counts an advisory once however many lockfiles carry it", () =>
		expectScene(
			{
				// The critical axios advisory again, locked in a second lockfile.
				findings: withAxiosCopies(() => ({
					id: FINDING_IDS.jwt,
					lockfilePath: "apps/admin/pnpm-lock.yaml",
				})),
				search: PAYMENTS,
			},
			(s) => {
				s.expect(inPlan(text("2 advisories"))).toExist()
				s.expect(inPlan(text("+1 lockfile"))).toExist()
			},
		))

	it("the plan says Unknown, not Not running, when production could not be read", () =>
		expectScene(
			{
				findings: {
					...findingsOf(NOW),
					production: { ...findingsOf(NOW).production, available: false },
				},
				search: PAYMENTS,
			},
			(s) => {
				s.expect(inPlan(text("Unknown"))).toExist()
				s.expect(inPlan(text("Not running"))).toBeAbsent()
			},
		))

	it("a repository with nothing to bump to says no fix exists yet", () =>
		expectScene({ search: { repo: REPOSITORY_IDS.web } }, (s) =>
			s.expect(text("None of 1 open advisory has a fixed version yet.")).toExist(),
		))
})
