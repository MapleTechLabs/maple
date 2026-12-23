/** The run page on fixture data, for its tests and lab entries: no API, no writes. */
import * as Policy from "@maple/domain/policy"
import { SecurityAuditRunId } from "@maple/domain/security-audit"
import { Component } from "effect/ui"
import { Effect, Layer, Schema } from "effect"
import {
	DEEP_RUN_IDS,
	eventsOf,
	labTargetsOf,
	RUN_IDS,
	runDetailOf,
	runFindingsOf,
	settingsOf,
	unitsOf,
} from "../../../lab/security-fixture"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import {
	GetSecurityRun,
	GetSecuritySettings,
	ListSecurityRunEvents,
	ListSecurityRunFindings,
	ListSecurityRunUnits,
	ListSecurityTargets,
} from "../../../queries/security-code"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SECURITY_NOW_MS, securityFixtureEnvelope } from "../fixtures"
import { CancelSecurityRun, FetchOlderEvents, RefreshRun, type RunModel, StartAnotherRun } from "./messages"
import { makeRunPage } from "./RunPage"

const now = SECURITY_NOW_MS

export type RunFixture = Readonly<{ runId: string; seed?: Partial<RunModel> | undefined }>

const fixtureData = ({ runId }: RunFixture) => {
	const detail = runDetailOf(now, runId)
	return Layer.mergeAll(
		ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
		GetSecurityRun.toLayer(() => Effect.succeed(detail)),
		GetSecuritySettings.toLayer(() => Effect.succeed(settingsOf(now))),
		ListSecurityRunEvents.toLayer(() => Effect.succeed(eventsOf(now, runId))),
		ListSecurityRunUnits.toLayer(() =>
			Effect.succeed(detail.unitTotal === 0 ? { units: [] } : unitsOf(runId)),
		),
		ListSecurityTargets.toLayer(() => Effect.succeed(labTargetsOf(now))),
		ListSecurityRunFindings.toLayer(() => Effect.succeed(runFindingsOf(now, runId))),
		RefreshRun.toLayer(() => Effect.void),
		FetchOlderEvents.toLayer(() => Effect.never),
		StartAnotherRun.toLayer(() => Effect.never),
		CancelSecurityRun.toLayer(() => Effect.never),
	)
}

/** The page as the fixture opens it: the clock read and the newest events page merged into its log. */
export const runFixturePage = (fixture: RunFixture, isClockFixed = false) =>
	makeRunPage({ nowMs: now, eventLog: eventsOf(now, fixture.runId).events, ...fixture.seed }, isClockFixed)

/** The page on fixtures with the real app requests and the fixtures' clock, for the shell lab's island. */
export const runIslandFixturePage = (fixture: RunFixture) =>
	runFixturePage(fixture, true).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

export const runFixtureProps = (
	fixture: RunFixture,
	envelope: NativePageEnvelope = securityFixtureEnvelope("org_lab"),
) => ({
	...envelope,
	runId: Schema.decodeSync(SecurityAuditRunId)(fixture.runId),
})

export const RUN_STATES: ReadonlyArray<readonly [string, RunFixture]> = [
	["run-live", { runId: RUN_IDS.dashboard }],
	["run-incomplete", { runId: RUN_IDS.billing }],
	["run-failed", { runId: RUN_IDS.terraform }],
	["run-cancelled", { runId: RUN_IDS.billingCancelled }],
	["run-deep-incomplete", { runId: DEEP_RUN_IDS.incomplete }],
	["run-deep-live", { runId: DEEP_RUN_IDS.live }],
	["run-checking", { runId: DEEP_RUN_IDS.checking }],
	["run-within-limit", { runId: DEEP_RUN_IDS.withinLimit }],
]
