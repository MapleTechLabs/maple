// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The repository scan pages on fixture data, for their tests and lab entries: no API. */
import {
	IntegrationsPersistenceError,
	type RepoScanFindingsResponse,
	RepoScanForbiddenError,
	type RepoScanRepositoriesResponse,
} from "@maple/domain/http"
import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer } from "effect"
import {
	cleanRepositoriesOf,
	misconfigurationsOf,
	noFindings,
	noRepositories,
	noSandboxOf,
	partialScansOf,
	repositoriesOf,
	secretsOf,
	unscannedOf,
} from "../../../../lab/security-repo-scan-fixture"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import {
	ListRepoScanFindings,
	ListRepoScanRepositories,
	ReadRepoScanClock,
} from "../../../queries/security-repo-scan"
import {
	type FixtureGrants,
	grantsLayer,
	SECURITY_NOW_MS,
	securityFixtureEnvelope,
	silentAppRequests,
} from "../fixtures"
import {
	PollRepoScans,
	RefreshRepoScanFindings,
	RepoScanModel,
	RequestRepoScan,
	RetryRepoScan,
	UpdateRepoScanFinding,
} from "./messages"
import { seededRepoScanPage } from "./RepoScanPage"

export const REPO_SCAN_STATES = [
	"populated",
	"clean",
	"partial",
	"no-sandbox",
	"unscanned",
	"not-connected",
	"disabled",
	"forbidden",
	"error",
	"loading",
] as const
export type RepoScanState = (typeof REPO_SCAN_STATES)[number]

export type RepoScanFixture = Readonly<{
	kind: RepoScanFindingKind
	isEnabled: boolean
	grants: FixtureGrants
	/** `null` never answers. */
	repositories: Effect.Effect<RepoScanRepositoriesResponse, LoadFailure> | null
	findings: Effect.Effect<RepoScanFindingsResponse, LoadFailure> | null
	seed: Partial<RepoScanModel>
}>

const failureOf = (state: "forbidden" | "error") =>
	state === "forbidden"
		? toLoadFailure(new RepoScanForbiddenError({ message: "Missing security:manage" }))
		: toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" }))

/** One lab state of one page, as the Foldkit lab answered it. */
export const repoScanFixture = (kind: RepoScanFindingKind, state: RepoScanState): RepoScanFixture => {
	const now = SECURITY_NOW_MS
	const findings = kind === "secret" ? secretsOf(now) : misconfigurationsOf(now)
	const answered = (
		repositories: RepoScanRepositoriesResponse,
		found: RepoScanFindingsResponse,
	): RepoScanFixture => ({
		kind,
		isEnabled: true,
		grants: "admin",
		repositories: Effect.succeed(repositories),
		findings: Effect.succeed(found),
		seed: {},
	})
	switch (state) {
		case "populated":
			return answered(repositoriesOf(now), findings)
		case "clean":
			return answered(cleanRepositoriesOf(now), noFindings)
		case "partial":
			return answered(partialScansOf(now), findings)
		case "no-sandbox":
			return answered(noSandboxOf(now), findings)
		case "unscanned":
			return answered(unscannedOf(now), noFindings)
		case "not-connected":
			return answered(noRepositories, noFindings)
		case "forbidden":
		case "error":
			return { ...answered(noRepositories, noFindings), repositories: Effect.fail(failureOf(state)) }
		case "disabled":
			return {
				...answered(noRepositories, noFindings),
				isEnabled: false,
				repositories: null,
				findings: null,
			}
		case "loading":
			return { ...answered(noRepositories, noFindings), repositories: null, findings: null }
	}
}

/** Every state of both pages, named `<kind>-<state>` as the baselines are. */
export const REPO_SCAN_FIXTURES: ReadonlyArray<readonly [string, RepoScanFixture]> = Arr.flatMap(
	["secret", "misconfiguration"] as const,
	(kind) =>
		Arr.map(REPO_SCAN_STATES, (state) => [`${kind}-${state}`, repoScanFixture(kind, state)] as const),
)

const writes = Layer.mergeAll(
	RetryRepoScan.toLayer(() => Effect.void),
	PollRepoScans.toLayer(() => Effect.void),
	RefreshRepoScanFindings.toLayer(() => Effect.void),
	RequestRepoScan.toLayer(() => Effect.succeed({ queued: true })),
	UpdateRepoScanFinding.toLayer(() => Effect.never),
)

const fixtureData = (fixture: RepoScanFixture) =>
	Layer.mergeAll(
		grantsLayer(fixture.grants),
		ReadRepoScanClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		ListRepoScanRepositories.toLayer(() => fixture.repositories ?? Effect.never),
		ListRepoScanFindings.toLayer(() => fixture.findings ?? Effect.never),
		writes,
	)

/** Every service the page needs, app requests dropped. */
export const repoScanFixtureLayer = (fixture: RepoScanFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

export const repoScanFixturePage = (fixture: RepoScanFixture) => seededRepoScanPage(fixture.seed)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const repoScanIslandFixturePage = (fixture: RepoScanFixture) =>
	repoScanFixturePage(fixture).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

export const repoScanFixtureProps = <E extends NativePageEnvelope>(
	envelope: E,
	fixture: RepoScanFixture,
) => ({
	...envelope,
	context: { ...envelope.context, hasSecurityPosture: fixture.isEnabled },
	kind: fixture.kind,
})

export const repoScanFixtureEnvelope = (fixture: RepoScanFixture) =>
	repoScanFixtureProps(securityFixtureEnvelope("org_lab"), fixture)
