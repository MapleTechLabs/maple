// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Dependencies scene tests, on the Effect UI page (part 1): reads, the whole-tab
// states, production coverage and what counts as clean.
import type { DependencyScanRepository } from "@maple/domain/http"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	findingsOf,
	neverScannedOf,
	noFindings,
	noRepositories,
	PAYMENTS_ID,
	repositoriesOf,
} from "../../../../lab/security-dependencies-fixture"
import { AppRoute, hrefOf } from "../../../../route"
import { RetryDependencies } from "../../../queries/security-dependencies"
import { DependenciesPageNoDeps } from "./DependenciesPage"
import { reasonErrorOf } from "./derive"
import {
	ADVISORIES,
	ENGINEER,
	link,
	matching,
	NOW,
	props,
	expectRun,
	expectScene,
	text,
} from "./story-helpers"

type Repository = DependencyScanRepository

/** The fixture's repositories with `f` applied to each. */
const reposWith = (f: (repository: Repository) => Repository) => ({
	repositories: Arr.map(repositoriesOf(NOW).repositories, f),
})

/** Payments' running commits all in one scan state. */
const runningScan = (scanStatus: "running" | "failed" | null) =>
	reposWith((repository) =>
		repository.id === PAYMENTS_ID
			? {
					...repository,
					runningCommits: Arr.map(repository.runningCommits, (commit) => ({
						...commit,
						scanStatus,
					})),
				}
			: repository,
	)

const notInProduction = {
	...findingsOf(NOW),
	findings: Arr.map(findingsOf(NOW).findings, (finding) => ({ ...finding, production: [] })),
}

/** Every scanned repository's latest scan changed by `f`. */
const scansWith = (
	f: (scan: NonNullable<Repository["latestScan"]>) => NonNullable<Repository["latestScan"]>,
) =>
	reposWith((repository) =>
		repository.latestScan === null ? repository : { ...repository, latestScan: f(repository.latestScan) },
	)

describe("security dependencies tab", () => {
	it("entering reads the repositories and the findings", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* Story.make(DependenciesPageNoDeps, props())
				s.loaded("clock", NOW)
				s.loaded("grants", ENGINEER)
				expect(s.queries.repositories.waiting).toBe(true)
				expect(s.queries.findings.waiting).toBe(true)
				s.loaded("repositories", repositoriesOf(NOW))
				s.loaded("findings", findingsOf(NOW))
			}),
		))

	it("while loading, the tab strip shows and the content is busy", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(DependenciesPageNoDeps, props())
				s.loaded("clock", NOW)
				s.loaded("grants", ENGINEER)
				s.keepPending("repositories")
				s.keepPending("findings")
				s.expect(link(/Dependencies/)).toExist()
				s.expect(text("Repositories")).toBeAbsent()
			}),
		))

	it("a failed read shows the error with a retry that reads again", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(DependenciesPageNoDeps, props())
				s.loaded("clock", NOW)
				s.loaded("grants", ENGINEER)
				s.loadFailed("repositories", toLoadFailure(new Error("unexpected body")))
				s.loaded("findings", findingsOf(NOW))
				s.expect(text("Couldn't load dependency scans")).toExist()
				s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryDependencies)
				s.resolve(RetryDependencies, Component.noop)
				s.loaded("repositories", repositoriesOf(NOW))
				s.loaded("findings", findingsOf(NOW))
				s.expect(text("Couldn't load dependency scans")).toBeAbsent()
			}),
		))

	it("with no connected repository, the tab is the GitHub on-ramp", () =>
		expectScene({ repositories: noRepositories, findings: noFindings }, (s) => {
			s.expect(text("Connect a repository to scan its dependencies")).toExist()
			s.expect(link("Connect GitHub")).toHaveAttribute(
				"href",
				hrefOf(AppRoute.Integrations({ search: {} })),
			)
			s.expect(text("Vulnerable packages")).toBeAbsent()
		}))

	it("connected but never scanned says the first scan is coming and offers Scan now", () =>
		expectScene({ repositories: neverScannedOf(NOW), findings: noFindings }, (s) => {
			s.expect(text("First scan is on its way")).toExist()
			s.expect(text("Not scanned yet")).toExist()
			s.expect(text("Vulnerable packages")).toBeAbsent()
		}))

	it("before any scan, the URL's tab still decides the view", () =>
		expectScene({ repositories: neverScannedOf(NOW), findings: noFindings, search: ADVISORIES }, (s) => {
			s.expect(text("First scan is on its way")).toExist()
			s.expect(link(/^Advisories/)).toHaveAttribute("aria-current", "page")
			s.expect(HtmlLocator.role("table", { name: "Repositories" })).toBeAbsent()
		}))

	it("names the busiest service running each finding, and says when one is not deployed", () =>
		expectScene({ search: ADVISORIES }, (s) => {
			s.expect(text("api-gateway +1")).toExist()
			s.expect(text("2.6M spans/day")).toExist()
			s.expect(text("payments-worker")).toExist()
			s.expect(text("Not running")).toExist()
			s.expect(matching(/vcs\.ref\.head\.revision/)).toBeAbsent()
		}))

	it("says a running commit is not scanned yet, not absent and not scanning, before any scan of it", () =>
		expectScene(
			{ repositories: runningScan(null), findings: notInProduction, search: ADVISORIES },
			(s) => {
				s.expect(text("Not scanned yet")).toExist()
				s.expect(text("Scanning")).toBeAbsent()
				s.expect(text("api-gateway +1")).toBeAbsent()
			},
		))

	it("says a finding is being scanned, not absent, while a running commit's scan runs", () =>
		expectScene(
			{ repositories: runningScan("running"), findings: notInProduction, search: ADVISORIES },
			(s) => {
				s.expect(text("Scanning")).toExist()
				s.expect(text("api-gateway +1")).toBeAbsent()
			},
		))

	it("says a running commit's scan failed instead of claiming it is still scanning", () =>
		expectScene(
			{ repositories: runningScan("failed"), findings: notInProduction, search: ADVISORIES },
			(s) => {
				s.expect(text("Scan failed")).toExist()
				s.expect(text("Scanning")).toBeAbsent()
			},
		))

	it("does not call a repository clean when its only scan failed", () =>
		expectScene(
			{ repositories: scansWith((scan) => ({ ...scan, status: "failed" })), findings: noFindings },
			(s) => s.expect(text("No known vulnerable packages")).toBeAbsent(),
		))

	it("does not call a repository clean when its scan could not read a lockfile", () =>
		expectScene(
			{
				repositories: scansWith((scan) => ({
					...scan,
					status: "completed",
					lockfiles: Arr.map(scan.lockfiles, (lockfile) => ({ ...lockfile, status: "too_large" })),
				})),
				findings: noFindings,
			},
			(s) => s.expect(text("No known vulnerable packages")).toBeAbsent(),
		))

	it("does not call a repository clean when its scan left advisories unread", () =>
		expectScene(
			{
				repositories: scansWith((scan) => ({
					...scan,
					status: "completed",
					error: "612 known vulnerabilities past the 500 a scan reads were left out",
					lockfiles: Arr.map(scan.lockfiles, (lockfile) => ({ ...lockfile, status: "parsed" })),
				})),
				findings: noFindings,
			},
			(s) => s.expect(text("No known vulnerable packages")).toBeAbsent(),
		))

	it("says Unknown, not Not running, when more commits ran than were read", () =>
		expectScene(
			{
				findings: {
					...findingsOf(NOW),
					production: { ...findingsOf(NOW).production, complete: false },
				},
				search: ADVISORIES,
			},
			(s) => {
				s.expect(text("Not running")).toBeAbsent()
				s.expect(text("Unknown")).toExist()
			},
		))

	it("caps a triage reason as the API does, untrimmed", () => {
		expect(reasonErrorOf(Str.repeat(10)(" ") + Str.repeat(495)("x"))).not.toBeNull()
		expect(reasonErrorOf(Str.repeat(500)("x"))).toBeNull()
		expect(reasonErrorOf("   ")).not.toBeNull()
	})

	it("explains why findings cannot be tied to production when no service reports its commit", () =>
		expectScene(
			{
				findings: {
					...notInProduction,
					production: { available: true, runningServices: 0, linkedServices: 0, complete: true },
				},
				search: ADVISORIES,
			},
			(s) => {
				s.expect(matching(/vcs\.ref\.head\.revision/)).toExist()
				s.expect(text("Unknown")).toExist()
				s.expect(text("api-gateway +1")).toBeAbsent()
			},
		))

	it("scanned with nothing open shows the calm clean state", () => {
		// Clean needs every lockfile read; the fixture's unsupported and failed ones are not.
		const allParsed = scansWith((scan) => ({
			...scan,
			lockfiles: Arr.map(scan.lockfiles, (lockfile) => ({ ...lockfile, status: "parsed" })),
		}))
		const settled = Arr.filter(findingsOf(NOW).findings, (finding) => finding.status !== "open")
		return expectScene(
			{ repositories: allParsed, findings: { ...findingsOf(NOW), findings: settled } },
			(s) => {
				s.expect(text("No known vulnerable packages")).toExist()
				s.expect(text("axios")).toBeAbsent()
			},
		)
	})
})
