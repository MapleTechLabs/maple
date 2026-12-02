// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Dependencies page on fixture data, for its tests and lab entries: no API. */
import {
	DependencyScanPersistenceError,
	type DependencyFindingsResponse,
	type DependencyScanRepositoriesResponse,
} from "@maple/domain/http"
import { DependencyFindingId } from "@maple/domain/dependency-scan"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import {
	cleanRepositoriesOf,
	FINDING_IDS,
	findingsOf,
	largeOrgOf,
	manyRepositoriesOf,
	neverScannedOf,
	noFindings,
	noRepositories,
	PAYMENTS_ID,
	repositoriesOf,
} from "../../../../lab/security-dependencies-fixture"
import type { SecurityDependenciesSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import {
	ListDependencyFindings,
	ListDependencyRepositories,
	PollDependencyRepositories,
	ReadDependenciesClock,
	RefreshDependencyFindings,
	RetryDependencies,
	ScanRepository,
	TriageDependencyFinding,
} from "../../../queries/security-dependencies"
import {
	type FixtureGrants,
	grantsLayer,
	SECURITY_NOW_MS,
	securityFixtureEnvelope,
	silentAppRequests,
} from "../fixtures"
import { DependenciesDef, subscriptions, view } from "./DependenciesPage"
import type { DependenciesModel } from "./model"
import { initialModel } from "./state"
import { dependenciesUpdate } from "./update"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type DependenciesFixture = Readonly<{
	repositories: Answer<DependencyScanRepositoriesResponse>
	findings: Answer<DependencyFindingsResponse>
	search?: SecurityDependenciesSearch
	/** The finding whose sheet is open at entry. */
	openFinding?: string
	grants?: FixtureGrants
}>

const fixtureData = (fixture: DependenciesFixture) =>
	Layer.mergeAll(
		ListDependencyRepositories.toLayer(() => fixture.repositories ?? Effect.never),
		ListDependencyFindings.toLayer(() => fixture.findings ?? Effect.never),
		ReadDependenciesClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		grantsLayer(fixture.grants ?? "admin"),
		ScanRepository.toLayer(() => Effect.succeed({ queued: true })),
		TriageDependencyFinding.toLayer(() => Effect.never),
		RetryDependencies.toLayer(() => Effect.void),
		PollDependencyRepositories.toLayer(() => Effect.void),
		RefreshDependencyFindings.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped. */
export const dependenciesFixtureLayer = (fixture: DependenciesFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

/** The page's props over the hosted product's envelope, at the fixture's URL. */
export const dependenciesFixtureProps = (fixture: DependenciesFixture) => ({
	...securityFixtureEnvelope("org_lab"),
	search: fixture.search ?? {},
})

/** The page entered with `seed` over its entry Model. */
export const seededDependenciesPage = (seed: Partial<DependenciesModel> = {}) =>
	DependenciesDef.make({
		init: ($) => $.set({ ...initialModel, ...seed }),
		update: dependenciesUpdate,
		subscriptions,
		view,
	})

/** The page as the fixture enters it: a finding's sheet open when it names one. */
export const dependenciesFixturePage = (fixture: DependenciesFixture) =>
	seededDependenciesPage(
		fixture.openFinding === undefined
			? {}
			: {
					selectedId: Schema.decodeSync(DependencyFindingId)(fixture.openFinding),
					isSheetOpen: true,
				},
	)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const dependenciesIslandFixturePage = (fixture: DependenciesFixture) =>
	dependenciesFixturePage(fixture).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

const now = SECURITY_NOW_MS
const ok = <A>(value: A): Answer<A> => Effect.succeed(value)

const populated = (rest: Partial<DependenciesFixture> = {}): DependenciesFixture => ({
	repositories: ok(repositoriesOf(now)),
	findings: ok(findingsOf(now)),
	...rest,
})

const large = (search: SecurityDependenciesSearch = {}): DependenciesFixture => {
	const answers = largeOrgOf(now, 300)
	return { repositories: ok(answers.repositories), findings: ok(answers.findings), search }
}

/** Each state the page draws, as the lab and the baselines name it. */
export const DEPENDENCIES_STATES: ReadonlyArray<readonly [string, DependenciesFixture]> = [
	["dependencies", populated()],
	// The baseline dropped `data-starting-style`: the Foldkit page drew its sheet mid-entry, while a
	// seeded Model mounts it open (no entry transition). Same open sheet.
	["dependencies-finding", populated({ openFinding: FINDING_IDS.axios })],
	["dependencies-repository", populated({ search: { repo: PAYMENTS_ID } })],
	["dependencies-advisories", populated({ search: { view: "advisories" } })],
	["dependencies-repository-advisories", populated({ search: { repo: PAYMENTS_ID, view: "advisories" } })],
	[
		"dependencies-many",
		{
			repositories: ok(manyRepositoriesOf(now).repositories),
			findings: ok(manyRepositoriesOf(now).findings),
		},
	],
	["dependencies-large", large()],
	["dependencies-large-advisories", large({ view: "advisories" })],
	// acme/notifications-188, the riskiest of the 300.
	["dependencies-large-repository", large({ repo: "a0000000-0000-4000-8000-0000000000bc" })],
	["dependencies-repositories", populated({ search: { view: "repositories" } })],
	[
		"dependencies-clean",
		{
			repositories: ok(cleanRepositoriesOf(now)),
			findings: ok({
				...findingsOf(now),
				findings: Arr.filter(findingsOf(now).findings, (finding) => finding.status !== "open"),
			}),
		},
	],
	["dependencies-never-scanned", { repositories: ok(neverScannedOf(now)), findings: ok(noFindings) }],
	["dependencies-no-github", { repositories: ok(noRepositories), findings: ok(noFindings) }],
	[
		"dependencies-error",
		{
			repositories: Effect.fail(
				toLoadFailure(
					new DependencyScanPersistenceError({ message: "Dependency scans are unavailable" }),
				),
			),
			findings: ok(noFindings),
		},
	],
	["dependencies-loading", { repositories: null, findings: null }],
]
