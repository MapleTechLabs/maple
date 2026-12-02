// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Compliance page on fixture data, for its tests and lab entries: no API, no writes. */
import {
	ComplianceDisabledError,
	CompliancePersistenceError,
	type ComplianceControlsResponse,
	type ComplianceSummaryResponse,
	IntegrationsForbiddenError,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import {
	cisEarlierVersionsPage,
	nothingConnectedControls,
	nothingConnectedSummary,
	partialControlsPage,
	populatedControlsPage,
	populatedSummary,
} from "../../../../lab/security-compliance-fixture"
import { appRequestsLayer } from "../../../app-requests"
import { ReadComplianceControls, ReadComplianceSummary } from "../../../queries/security-compliance"
import { SECURITY_NOW_MS, silentAppRequests } from "../fixtures"
import { CompliancePageNoDeps } from "./CompliancePage"
import { ExportComplianceCsv, RetryCompliance } from "./messages"

type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type ComplianceFixture = Readonly<{
	/** Each read's answer; `null` never answers (still loading). */
	summary: Answer<ComplianceSummaryResponse>
	controls: Answer<ComplianceControlsResponse>
}>

const fixtureData = (fixture: ComplianceFixture) =>
	Layer.mergeAll(
		ReadComplianceSummary.toLayer(() => fixture.summary ?? Effect.never),
		ReadComplianceControls.toLayer(() => fixture.controls ?? Effect.never),
		RetryCompliance.toLayer(() => Effect.void),
		ExportComplianceCsv.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped. */
export const complianceFixtureLayer = (fixture: ComplianceFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const complianceIslandFixturePage = (fixture: ComplianceFixture) =>
	CompliancePageNoDeps.pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

const both = (failure: LoadFailure): ComplianceFixture => ({
	summary: Effect.fail(failure),
	controls: Effect.fail(failure),
})

const loaded = (
	summary: ComplianceSummaryResponse,
	controls: ComplianceControlsResponse,
): ComplianceFixture => ({ summary: Effect.succeed(summary), controls: Effect.succeed(controls) })

const now = SECURITY_NOW_MS

/** Each state the page draws, as the lab and the baselines name it. */
export const COMPLIANCE_STATES: ReadonlyArray<readonly [string, ComplianceFixture]> = [
	["populated", loaded(populatedSummary(now), populatedControlsPage(now))],
	["partial", loaded(populatedSummary(now), partialControlsPage(now))],
	["cis-earlier-versions", loaded(populatedSummary(now), cisEarlierVersionsPage(now))],
	["nothing-connected", loaded(nothingConnectedSummary(now), nothingConnectedControls(now))],
	["disabled", both(toLoadFailure(new ComplianceDisabledError({ message: "Compliance is not enabled." })))],
	[
		"forbidden",
		both(toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" }))),
	],
	["error", both(toLoadFailure(new CompliancePersistenceError({ message: "Database unavailable" })))],
	["loading", { summary: null, controls: null }],
]
