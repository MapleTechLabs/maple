// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloud page on fixture data, for its tests and lab entries: no API. */
import {
	type CloudFindingDetailResponse,
	type CloudFindingsListResponse,
	type CloudSecurityOverviewResponse,
	CloudSecurityPersistenceError,
} from "@maple/domain/http"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option } from "effect"
import {
	allClearOverview,
	awsWithGcpRequestedOverview,
	CLOUD_DETAIL_SEARCH,
	cloudFindingDetailOf,
	cloudFindingsOf,
	failingOverview,
	GCP_DETAIL_SEARCH,
	gcpDeniedOverview,
	gcpFindingDetailOf,
	gcpFindingsOf,
	gcpModuleOverview,
	gcpNotActivatedOverview,
	gcpOnlyOverview,
	mixedFindingsOf,
	mixedOverview,
	moduleOverview,
	noCloudFindings,
	noConnectionOverview,
	populatedOverview,
} from "../../../../lab/security-cloud-fixture"
import type { SecurityCloudFindingSearch, SecurityCloudSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import {
	CloudOverview,
	GetCloudFinding,
	ListCloudFindings,
	ReadCloudClock,
} from "../../../queries/security-cloud"
import { SECURITY_NOW_MS, securityFixtureEnvelope, silentAppRequests } from "../fixtures"
import { CloudPageNoDeps } from "./CloudPage"
import { RetryCloud } from "./messages"

export type CloudFixture = Readonly<{
	screen: "list" | "finding"
	search: SecurityCloudSearch
	findingSearch: SecurityCloudFindingSearch
	overview: Effect.Effect<CloudSecurityOverviewResponse, LoadFailure> | null
	/** The first page; later pages never answer. */
	findings: Effect.Effect<CloudFindingsListResponse, LoadFailure> | null
	detail: Effect.Effect<CloudFindingDetailResponse, LoadFailure> | null
}>

const fixtureData = (fixture: CloudFixture) =>
	Layer.mergeAll(
		ReadCloudClock.toLayer(() => Effect.succeed(SECURITY_NOW_MS)),
		CloudOverview.toLayer(() => fixture.overview ?? Effect.never),
		ListCloudFindings.toLayer((_args, offset) =>
			Option.isSome(offset) || fixture.findings === null ? Effect.never : fixture.findings,
		),
		GetCloudFinding.toLayer(() => fixture.detail ?? Effect.never),
		RetryCloud.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped. */
export const cloudFixtureLayer = (fixture: CloudFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const cloudIslandFixturePage = (fixture: CloudFixture) =>
	CloudPageNoDeps.pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

export const cloudFixtureProps = <E extends NativePageEnvelope>(envelope: E, fixture: CloudFixture) => ({
	...envelope,
	screen: fixture.screen,
	search: fixture.search,
	findingSearch: fixture.findingSearch,
})

export const cloudFixtureEnvelope = (fixture: CloudFixture) =>
	cloudFixtureProps(securityFixtureEnvelope("org_lab"), fixture)

const now = SECURITY_NOW_MS

const list = (
	overview: CloudSecurityOverviewResponse,
	findings: CloudFindingsListResponse | "failed",
): CloudFixture => ({
	screen: "list",
	search: {},
	findingSearch: {},
	overview: Effect.succeed(overview),
	findings:
		findings === "failed"
			? Effect.fail(
					toLoadFailure(
						new CloudSecurityPersistenceError({ message: "Cloud findings are unavailable" }),
					),
				)
			: Effect.succeed(findings),
	detail: null,
})

const finding = (
	overview: CloudSecurityOverviewResponse,
	findingSearch: SecurityCloudFindingSearch,
	detail: CloudFindingDetailResponse,
): CloudFixture => ({
	screen: "finding",
	search: {},
	findingSearch,
	overview: Effect.succeed(overview),
	findings: null,
	detail: Effect.succeed(detail),
})

/** Each state the page draws, as the lab and the baselines name it. */
export const CLOUD_STATES: ReadonlyArray<readonly [string, CloudFixture]> = [
	["cloud", list(populatedOverview(now), cloudFindingsOf(now))],
	["cloud-no-connection", list(noConnectionOverview, noCloudFindings)],
	["cloud-not-requested", list(moduleOverview("not_requested"), noCloudFindings)],
	["cloud-awaiting-grant", list(moduleOverview("requested"), noCloudFindings)],
	["cloud-all-clear", list(allClearOverview(now), noCloudFindings)],
	["cloud-failing", list(failingOverview(now), noCloudFindings)],
	["cloud-error", list(populatedOverview(now), "failed")],
	["cloud-detail", finding(populatedOverview(now), CLOUD_DETAIL_SEARCH, cloudFindingDetailOf(now))],
	["cloud-mixed", list(mixedOverview(now), mixedFindingsOf(now))],
	["cloud-gcp-only", list(gcpOnlyOverview(now), gcpFindingsOf(now))],
	["cloud-gcp-not-requested", list(gcpModuleOverview("not_requested"), noCloudFindings)],
	["cloud-gcp-requested", list(gcpModuleOverview("requested"), noCloudFindings)],
	["cloud-gcp-requested-with-aws", list(awsWithGcpRequestedOverview(now), cloudFindingsOf(now))],
	["cloud-gcp-not-activated", list(gcpNotActivatedOverview(now), noCloudFindings)],
	["cloud-gcp-denied", list(gcpDeniedOverview(now), noCloudFindings)],
	["cloud-gcp-detail", finding(gcpOnlyOverview(now), GCP_DETAIL_SEARCH, gcpFindingDetailOf(now))],
]
