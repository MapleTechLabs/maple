// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** All findings on fixture data, for its tests and lab entries: no API. */
import {
	DEFAULT_SECURITY_DUE_DAYS,
	IntegrationsPersistenceError,
	type SecurityFindingLinearResponse,
	SecurityFindingOwnersResponse,
	type SecurityFindingPolicy,
	SecurityFindingsForbiddenError,
	type SecurityFindingsListResponse,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import {
	clearFindings,
	findingOwners,
	partialFindings,
	populatedFindings,
} from "../../../../lab/security-findings-fixture"
import type { SecurityAllFindingsSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import { AlertDestinationRows } from "../../../queries/alerts"
import {
	GetFindingLinear,
	GetFindingPolicy,
	ListFindingOwners,
	ListSecurityFindings,
	ReadFindingsClock,
} from "../../../queries/security-findings"
import { SECURITY_NOW_MS, securityFixtureEnvelope, silentAppRequests } from "../fixtures"
import { seededFindingsPage } from "./FindingsPage"
import {
	CreateFindingIssue,
	type FindingsModel,
	RetryFindings,
	SaveFindingPolicy,
	SetFindingTracking,
	UnlinkFindingIssue,
} from "./messages"

export type FindingsFixture = Readonly<{
	search: SecurityAllFindingsSearch
	/** The first page; `null` never answers. Later pages never answer. */
	list: Effect.Effect<SecurityFindingsListResponse, LoadFailure> | null
	seed: Partial<FindingsModel>
}>

export const FINDINGS_OWNERS = Schema.decodeSync(SecurityFindingOwnersResponse)({ owners: findingOwners })
export const FINDINGS_POLICY: SecurityFindingPolicy = {
	dueDays: DEFAULT_SECURITY_DUE_DAYS,
	overdueDestinationIds: [],
}
export const FINDINGS_LINEAR: SecurityFindingLinearResponse = {
	connected: true,
	teams: [{ id: "team_sec", key: "SEC", name: "Security" }],
	defaultTeamId: "team_sec",
}

const now = SECURITY_NOW_MS
const answered = (
	page: SecurityFindingsListResponse,
	search: SecurityAllFindingsSearch = {},
): FindingsFixture => ({
	search,
	list: Effect.succeed(page),
	seed: {},
})
const failed = (failure: LoadFailure): FindingsFixture => ({
	search: {},
	list: Effect.fail(failure),
	seed: {},
})

/** Each state the page draws, as the lab and the baselines name it. */
export const FINDINGS_STATES: ReadonlyArray<readonly [string, FindingsFixture]> = [
	["populated", answered(populatedFindings(now))],
	["partial", answered(partialFindings(now))],
	["empty", answered(clearFindings(now))],
	["filtered-empty", answered(clearFindings(now), { source: "cloud", severity: "critical" })],
	[
		"disabled",
		failed(toLoadFailure(new SecurityPostureDisabledError({ message: "All findings is not enabled." }))),
	],
	[
		"forbidden",
		failed(toLoadFailure(new SecurityFindingsForbiddenError({ message: "Missing security:manage" }))),
	],
	["error", failed(toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" })))],
	["loading", { search: {}, list: null, seed: {} }],
]

const writes = Layer.mergeAll(
	RetryFindings.toLayer(() => Effect.void),
	SetFindingTracking.toLayer(() => Effect.never),
	SaveFindingPolicy.toLayer(() => Effect.never),
	CreateFindingIssue.toLayer(() => Effect.never),
	UnlinkFindingIssue.toLayer(() => Effect.never),
)

const fixtureData = (fixture: FindingsFixture) =>
	Layer.mergeAll(
		ReadFindingsClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		ListSecurityFindings.toLayer((_args, offset) =>
			Option.isSome(offset) || fixture.list === null ? Effect.never : fixture.list,
		),
		ListFindingOwners.toLayer(() => Effect.succeed(FINDINGS_OWNERS)),
		GetFindingPolicy.toLayer(() => Effect.succeed(FINDINGS_POLICY)),
		GetFindingLinear.toLayer(() => Effect.succeed(FINDINGS_LINEAR)),
		AlertDestinationRows.toLayer(() => Stream.make([])),
		writes,
	)

/** Every service the page needs, app requests dropped. */
export const findingsFixtureLayer = (fixture: FindingsFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

export const findingsFixturePage = (fixture: FindingsFixture) => seededFindingsPage(fixture.seed)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const findingsIslandFixturePage = (fixture: FindingsFixture) =>
	findingsFixturePage(fixture).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

export const findingsFixtureProps = <E extends NativePageEnvelope>(
	envelope: E,
	fixture: FindingsFixture,
) => ({
	...envelope,
	search: fixture.search,
})

export const findingsFixtureEnvelope = (fixture: FindingsFixture) =>
	findingsFixtureProps(securityFixtureEnvelope("org_lab"), fixture)
