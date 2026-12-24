// The Foldkit Cloud scene tests, on the Effect UI page: the setup states, the service notices, the
// list and its filters in the URL, how findings arrive, Try again and one finding's detail.
import { CLOUD_FINDING_SOURCE_SPECS } from "@maple/domain/cloud-security"
import {
	CloudFindingNotFoundError,
	type CloudFindingsListResponse,
	type CloudSecurityOverviewResponse,
	CloudSecurityPersistenceError,
} from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Select } from "@maple/views/kit/Select"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	allClearOverview,
	awsWithGcpRequestedOverview,
	CLOUD_DETAIL_SEARCH,
	cloudFindingDetailOf,
	cloudFindingsOf,
	failingOverview,
	firstReadPendingOverview,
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
} from "../../../lab/security-cloud-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityCloudFindingSearch, SecurityCloudSearch } from "../../../route/search"
import { Navigate } from "../../../app-requests"
import { securityFixtureEnvelope } from "../fixtures"
import { CloudPageNoDeps } from "./CloudPage"
import { listRequestOf } from "./derive"
import { CloudMessage as Msg, RetryCloud } from "./messages"

const NOW = Date.UTC(2026, 10, 16, 12, 0)
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const props = (
	screen: "list" | "finding",
	search: SecurityCloudSearch,
	findingSearch: SecurityCloudFindingSearch,
) => ({
	...securityFixtureEnvelope("org_story"),
	screen,
	search,
	findingSearch,
})
const listUrl = (search: SecurityCloudSearch) => hrefOf(AppRoute.SecurityCloud({ search }))
type Pending = { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }
const argsOf = (s: Pending) => s.pending[0]?.command.args

const text = (value: string) => Locator.text(value)
/** The innermost elements whose text matches `pattern`. */
const matching = (pattern: RegExp) =>
	Locator.make(`text ${String(pattern)}`, (root) =>
		Arr.filter(
			Locator.elements(root),
			(node) =>
				pattern.test(Locator.textOf(node)) &&
				!Arr.some(Locator.elements(node).slice(1), (child) => pattern.test(Locator.textOf(child))),
		),
	)
const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
const table = HtmlLocator.role("table", { name: "Cloud findings" })

/** The list with the clock, the overview and its first page answered. */
const listed = (
	overview: CloudSecurityOverviewResponse,
	page: CloudFindingsListResponse = noCloudFindings,
	search: SecurityCloudSearch = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(CloudPageNoDeps, props("list", search, {}))
		s.loaded("clock", NOW)
		s.loaded("overview", overview)
		s.loaded("findings", [page])
		return s
	})

const story = (search: SecurityCloudSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(CloudPageNoDeps, props("list", search, {}))
		s.loaded("clock", NOW)
		s.loaded("overview", populatedOverview(NOW))
		s.loaded("findings", [cloudFindingsOf(NOW)])
		return s
	})

describe("security cloud findings: setup and notices", () => {
	it("an org with no cloud is pointed at connecting AWS or Google Cloud", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(noConnectionOverview)
					s.expect(text("Connect a cloud to see its security findings")).toExist()
					s.expect(link("Connect AWS")).toHaveAttribute(
						"href",
						hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } })),
					)
					s.expect(link("Connect Google Cloud")).toHaveAttribute(
						"href",
						hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } })),
					)
					s.expect(table).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// an org with only Google Cloud is told to turn on Security findings, or to run its setup again
		await expect(
			run(
				Effect.gen(function* () {
					const connector = hrefOf(AppRoute.Integrations({ search: { integration: "gcp" } }))
					const off = yield* listed(gcpModuleOverview("not_requested"))
					off.expect(text("Turn on Security findings for Google Cloud")).toExist()
					off.expect(link("Open the Google Cloud connector")).toHaveAttribute("href", connector)
					off.expect(text("Connect a cloud to see its security findings")).toBeAbsent()
					const asked = yield* listed(gcpModuleOverview("requested"))
					asked.expect(text("Run the Google Cloud setup again to finish")).toExist()
					asked.expect(link("Get the updated setup")).toHaveAttribute("href", connector)
				}),
			),
		).resolves.toBeUndefined()

		// AWS findings still list while the Google Cloud connector waits for its setup
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(awsWithGcpRequestedOverview(NOW), cloudFindingsOf(NOW))
					s.expect(table).toExist()
					s.expect(text("Run the Google Cloud setup again to read its findings")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a connection that does not ask for the module, or is not granted it yet, says what to do
		await expect(
			run(
				Effect.gen(function* () {
					const manage = hrefOf(AppRoute.Integrations({ search: { integration: "aws" } }))
					const off = yield* listed(moduleOverview("not_requested"))
					off.expect(text("Turn on the Security scan module")).toExist()
					off.expect(link("Open the AWS connection")).toHaveAttribute("href", manage)
					const asked = yield* listed(moduleOverview("requested"))
					asked.expect(text("Update the AWS stack to finish")).toExist()
					asked.expect(link("Get the updated stack")).toHaveAttribute("href", manage)
				}),
			),
		).resolves.toBeUndefined()

		// Security Command Center not activated or refused says so for the scope
		await expect(
			run(
				Effect.gen(function* () {
					const off = yield* listed(gcpNotActivatedOverview(NOW))
					off.expect(text("Security Command Center is not activated for acme-prod")).toExist()
					off.expect(link("Activate Security Command Center")).toHaveAttribute(
						"href",
						CLOUD_FINDING_SOURCE_SPECS.security_command_center.enableUrl,
					)
					const denied = yield* listed(gcpDeniedOverview(NOW))
					denied
						.expect(text("The connector may not read Security Command Center for acme-prod"))
						.toExist()
					denied
						.expect(link("Run the Google Cloud setup again"))
						.toHaveAttribute(
							"href",
							hrefOf(AppRoute.Integrations({ search: { integration: "gcp" } })),
						)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a service that is off in a region is named, with where to turn it on", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(populatedOverview(NOW), cloudFindingsOf(NOW))
					s.expect(text("Inspector is off in eu-west-1")).toExist()
					s.expect(link("Turn on Inspector")).toHaveAttribute(
						"href",
						CLOUD_FINDING_SOURCE_SPECS.inspector.enableUrl,
					)
				}),
			),
		).resolves.toBeUndefined()

		// a failing or refused service shows the error it reported
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(failingOverview(NOW))
					s.expect(text("Reading Security Hub failed in eu-west-1, us-east-1")).toExist()
					s.expect(text("ThrottlingException: Rate exceeded")).toExist()
					s.expect(text("The role may not read IAM Access Analyzer in us-east-1")).toExist()
					s.expect(link("Update the AWS stack")).toExist()
					s.expect(text("No active findings from the services that answered")).toExist()
					s.expect(Locator.text("No active findings", { exact: true })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// before the first read an empty list says it is waiting, filtered or not
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(firstReadPendingOverview)
					s.expect(text("Waiting for the first read")).toExist()
					s.expect(text("No active findings")).toBeAbsent()
					const filtered = yield* listed(firstReadPendingOverview, noCloudFindings, {
						severity: "critical",
					})
					filtered.expect(text("Waiting for the first read")).toExist()
					filtered.expect(text("No findings match these filters")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// no active finding anywhere reads as all clear
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(allClearOverview(NOW))
					s.expect(Locator.text("No active findings", { exact: true })).toExist()
					s.expect(text("No findings match these filters")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("security cloud findings: the list", () => {
	it("findings from both clouds list together, each with its cloud", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(mixedOverview(NOW), mixedFindingsOf(NOW))
					s.expect(link("Public bucket ACL")).toExist()
					s.expect(link("S3 general purpose buckets should block public access")).toExist()
					s.expect(text("acme-prod · global")).toExist()
					s.expect(text("123456789012 · us-east-1")).toExist()
					s.expect(HtmlLocator.role("combobox", { name: "Cloud" })).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the cloud filter sends providers, and narrows the sources offered
		await expect(
			run(
				Effect.gen(function* () {
					expect(listRequestOf({ provider: "gcp" })).toEqual({ providers: ["gcp"] })
					expect(listRequestOf({ provider: "azure" })).toEqual({})
					// A Google Cloud location and project id are filters the request keeps.
					expect(listRequestOf({ region: "global", account: "acme-prod" })).toEqual({
						region: "global",
						accountId: "acme-prod",
					})
					const s = yield* listed(mixedOverview(NOW), mixedFindingsOf(NOW), { provider: "gcp" })
					// The source list, drawn open.
					s.givenChild(Select, "cloud-findings-filter-source", {
						phase: "open",
						generation: 0,
						side: "bottom",
						align: "start",
						highlighted: null,
						isAlignedWithTrigger: true,
						scrollArrows: { up: false, down: false },
					})
					s.expect(HtmlLocator.role("option", { name: "Security Command Center" })).toExist()
					s.expect(HtmlLocator.role("option", { name: "GuardDuty" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// one cloud connected offers no cloud filter
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(gcpOnlyOverview(NOW), gcpFindingsOf(NOW))
					s.expect(HtmlLocator.role("combobox", { name: "Cloud" })).toBeAbsent()
					s.expect(text("Live: findings arrive as Google Cloud reports them.")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// findings list with the services their resource serves, and a link to each finding
		await expect(
			run(
				Effect.gen(function* () {
					const page = cloudFindingsOf(NOW)
					const s = yield* listed(populatedOverview(NOW), page)
					s.expect(table).toExist()
					s.expect(text("checkout-api and 1 more, 1.3K requests")).toExist()
					s.expect(text("payments-webhook, 312 requests")).toExist()
					s.expect(text("No telemetry")).toExist()
					s.expect(link(page.findings[0]?.title ?? "")).toHaveAttribute(
						"href",
						hrefOf(AppRoute.SecurityCloudFinding({ search: CLOUD_DETAIL_SEARCH })),
					)
				}),
			),
		).resolves.toBeUndefined()

		// a page read without telemetry says so instead of claiming no service is affected
		await expect(
			run(
				Effect.gen(function* () {
					const page = cloudFindingsOf(NOW)
					const s = yield* listed(populatedOverview(NOW), {
						...page,
						telemetryMatched: false,
						findings: Arr.map(page.findings, (finding) => ({ ...finding, affectedServices: [] })),
					})
					s.expect(text("No telemetry")).toBeAbsent()
					s.expect(
						text(
							"Telemetry could not be fully read just now, so affected services may be missing.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("says which services' findings arrive live, and that the rest are polled", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const polled = allClearOverview(NOW)
					const pushed = (sources: ReadonlyArray<string>) => ({
						...polled,
						services: Arr.map(polled.services, (service) =>
							sources.includes(service.source)
								? { ...service, pushedAt: NOW - 60_000 }
								: service,
						),
					})
					const checked = matching(
						/^Checked every five minutes, and live once AWS sends a finding event/u,
					)
					const none = yield* listed(polled)
					none.expect(checked).toExist()
					const one = yield* listed(pushed(["guardduty"]))
					one.expect(matching(/^Live for GuardDuty: their findings arrive/u)).toExist()
					const all = yield* listed(
						pushed(["guardduty", "securityhub", "inspector", "access_analyzer"]),
					)
					all.expect(text("Live: findings arrive as AWS reports them.")).toExist()
					// Only GuardDuty and Inspector are on, and both deliver: every enabled service is live.
					const twoOn = yield* listed({
						...polled,
						services: Arr.filter(pushed(["guardduty", "inspector"]).services, (service) =>
							["guardduty", "inspector"].includes(service.source),
						),
					})
					twoOn.expect(text("Live: findings arrive as AWS reports them.")).toExist()
					// Events that stopped over a week ago no longer count, as the poller no longer counts them.
					const stale = yield* listed({
						...polled,
						services: Arr.map(polled.services, (service) => ({
							...service,
							pushedAt: NOW - 8 * 24 * 60 * 60_000,
						})),
					})
					stale.expect(checked).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a severity tile and the filters move the URL; the request drops values it has no name for
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedFilter({ filter: "severity", value: "critical" })).expectExact(Navigate)
					expect(argsOf(s)).toEqual({ url: listUrl({ severity: "critical" }), isReplace: false })
					s.resolve(Navigate, Component.noop)
					s.send(Msg.ChangedSearchText({ value: "  ssh " }))
					s.send(Msg.SubmittedSearch()).expectExact(Navigate)
					expect(argsOf(s)).toEqual({ url: listUrl({ q: "ssh" }), isReplace: false })
					s.resolve(Navigate, Component.noop)
					expect(
						listRequestOf({
							severity: "urgent",
							source: "guardduty",
							region: "moon",
							q: " ssh ",
						}),
					).toEqual({
						sources: ["guardduty"],
						search: "ssh",
					})
				}),
			),
		).resolves.toBeUndefined()

		// picking a cloud drops the other cloud's source, account and region, which would match nothing
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						severity: "high",
						source: "guardduty",
						account: "123456789012",
						region: "eu-west-1",
					})
					s.send(Msg.ChangedFilter({ filter: "provider", value: "gcp" })).expectExact(Navigate)
					expect(argsOf(s)).toEqual({
						url: listUrl({ severity: "high", provider: "gcp" }),
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// a search longer than the API takes is cut to it, not dropped
		await expect(
			run(
				Effect.gen(function* () {
					const long = Str.repeat(250)("x")
					expect(listRequestOf({ q: long })).toEqual({ search: Str.repeat(200)("x") })
					const s = yield* story()
					s.send(Msg.ChangedSearchText({ value: long }))
					s.send(Msg.SubmittedSearch()).expectExact(Navigate)
					expect(argsOf(s)).toEqual({ url: listUrl({ q: Str.repeat(200)("x") }), isReplace: false })
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// a filter picked while a search is only typed puts the box back to the applied search
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ChangedSearchText({ value: "ssh" }))
					s.send(Msg.ChangedFilter({ filter: "severity", value: "high" })).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
					expect(s.model.searchDraft).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a list that failed to load reads again on retry and the rail lists Cloud and marks it open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(CloudPageNoDeps, props("list", {}, {}))
					s.loaded("clock", NOW)
					s.loaded("overview", populatedOverview(NOW))
					s.loadFailed(
						"findings",
						toLoadFailure(new CloudSecurityPersistenceError({ message: "down" })),
					)
					s.expect(text("Couldn't load cloud findings")).toExist()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryCloud)
					s.resolve(RetryCloud, Component.noop)
					s.loaded("findings", [cloudFindingsOf(NOW)])
					s.expect(table).toExist()
				}),
			),
		).resolves.toBeUndefined()

		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(populatedOverview(NOW), cloudFindingsOf(NOW))
					s.expect(HtmlLocator.role("navigation", { name: "Security sources" })).toExist()
					s.expect(
						Locator.inside(
							HtmlLocator.role("navigation", { name: "Security sources" }),
							link(/Cloud/),
						),
					).toHaveAttribute("href", listUrl({}))
				}),
			),
		).resolves.toBeUndefined()
	})
})

/** A finding's page with the clock and the overview answered. */
const findingScene = (overview: CloudSecurityOverviewResponse, search: SecurityCloudFindingSearch) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(CloudPageNoDeps, props("finding", {}, search))
		s.loaded("clock", NOW)
		s.loaded("overview", overview)
		return s
	})

it("security cloud findings: one finding", async () => {
	// a finding shows its resource, affected services and the way to it in the AWS console
	await expect(
		run(
			Effect.gen(function* () {
				const detail = cloudFindingDetailOf(NOW)
				const s = yield* findingScene(populatedOverview(NOW), CLOUD_DETAIL_SEARCH)
				s.loaded("detail", detail)
				s.expect(HtmlLocator.role("heading", { name: new RegExp(detail.finding.title) })).toExist()
				s.expect(text("i-0c3f9a2b1d4e5f678")).toExist()
				s.expect(link(/Open in AWS console/)).toHaveAttribute("href", detail.finding.consoleUrl)
				s.expect(link("checkout-api")).toHaveAttribute(
					"href",
					hrefOf(AppRoute.Service({ serviceName: "checkout-api", search: {} })),
				)
			}),
		),
	).resolves.toBeUndefined()

	// a Google Cloud finding opens in the Google Cloud console
	await expect(
		run(
			Effect.gen(function* () {
				const detail = gcpFindingDetailOf(NOW)
				const s = yield* findingScene(gcpOnlyOverview(NOW), GCP_DETAIL_SEARCH)
				s.loaded("detail", detail)
				s.expect(link(/Open in Google Cloud console/)).toHaveAttribute(
					"href",
					detail.finding.consoleUrl,
				)
				s.expect(link(/Open in AWS console/)).toBeAbsent()
				s.expect(Locator.text("Project", { exact: true })).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a finding the store no longer has, or an incomplete link, says so
	await expect(
		run(
			Effect.gen(function* () {
				const gone = yield* findingScene(populatedOverview(NOW), CLOUD_DETAIL_SEARCH)
				gone.loadFailed(
					"detail",
					toLoadFailure(new CloudFindingNotFoundError({ message: "No such finding." })),
				)
				gone.expect(text("This finding is not here")).toExist()
				// An incomplete link names no finding: nothing is asked for.
				const incomplete = yield* findingScene(populatedOverview(NOW), { id: "f-1" })
				incomplete.expect(text("This finding is not here")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})
