// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The finding page on fixture data, for its tests and lab entries: no API, no writes. */
import { SecurityAuditForbiddenError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Schema } from "effect"
import { DEEP_TARGET_ID, findingsOf, labTargetsOf, TARGET_IDS } from "../../../../lab/security-fixture"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import { ListSecurityFindings, ListSecurityTargets } from "../../../queries/security-code"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SECURITY_NOW_MS, securityFixtureEnvelope, silentAppRequests } from "../fixtures"
import { makeFindingPage } from "./FindingPage"
import { type FindingModel, RetryFinding, UpdateFindingStatus } from "./messages"

const now = SECURITY_NOW_MS

export type FindingFixture = Readonly<{
	targetId: string
	fingerprint: string
	/** An engineer is refused the findings; an admin reads them. */
	isMember?: boolean | undefined
	seed?: Partial<FindingModel> | undefined
}>

const fixtureData = (fixture: FindingFixture) =>
	Layer.mergeAll(
		ReadSessionGrants.toLayer(() =>
			Effect.succeed(fixture.isMember === true ? [] : Policy.allPermissions),
		),
		ListSecurityFindings.toLayer(() =>
			fixture.isMember === true
				? Effect.fail(toLoadFailure(new SecurityAuditForbiddenError({ message: "Admins only" })))
				: Effect.succeed(findingsOf(now, fixture.targetId)),
		),
		ListSecurityTargets.toLayer(() => Effect.succeed(labTargetsOf(now))),
		RetryFinding.toLayer(() => Effect.void),
		UpdateFindingStatus.toLayer(() => Effect.never),
	)

export const findingFixtureLayer = (fixture: FindingFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

export const findingFixturePage = (fixture: FindingFixture, isClockFixed = false) =>
	makeFindingPage({ nowMs: now, ...fixture.seed }, isClockFixed)

/** The page on fixtures with the real app requests and the fixtures' clock, for the shell lab's island. */
export const findingIslandFixturePage = (fixture: FindingFixture) =>
	findingFixturePage(fixture, true).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

export const findingFixtureProps = (
	fixture: FindingFixture,
	envelope: NativePageEnvelope = securityFixtureEnvelope("org_lab"),
) => ({
	...envelope,
	targetId: Schema.decodeSync(SecurityAuditTargetId)(fixture.targetId),
	fingerprint: fixture.fingerprint,
})

const CRITICAL = { targetId: TARGET_IDS.gateway, fingerprint: "exports-tenant-body-8b9e" }

/** Each state the page draws, as the lab and the baselines name it. */
export const FINDING_STATES: ReadonlyArray<readonly [string, FindingFixture]> = [
	["finding", CRITICAL],
	// Dismiss picked and submitted without a reason.
	[
		"finding-triage",
		{ ...CRITICAL, seed: { picked: "dismissed", highlightedIndex: 1, isTriageSubmitted: true } },
	],
	["finding-member", { ...CRITICAL, isMember: true }],
	["finding-lead", { targetId: DEEP_TARGET_ID, fingerprint: "export-retry-c3d2" }],
]
