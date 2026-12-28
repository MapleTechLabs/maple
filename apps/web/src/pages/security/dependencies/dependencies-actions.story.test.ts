// The Foldkit Dependencies scene tests, on the Effect UI page (part 3): 300 repositories, the
// switcher's scope, Scan now and its polling.
import { DependencyScanPersistenceError } from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	findingsOf,
	largeOrgOf,
	neverScannedOf,
	noFindings,
	PAYMENTS_ID,
	REPOSITORY_IDS,
	repositoriesOf,
	rescannedOf,
} from "../../../lab/security-dependencies-fixture"
import { AppRoute, hrefOf } from "../../../route"
import { Navigate, ShowToast } from "../../../app-requests"
import {
	PollDependencyRepositories,
	RefreshDependencyFindings,
	ScanRepository,
} from "../../../queries/security-dependencies"
import { DependenciesMessage as Msg } from "./messages"
import { seededDependenciesPage } from "./fixtures"
import {
	argsOf,
	button,
	ENGINEER,
	expectRun,
	expectScene,
	navigated,
	NOW,
	props,
	story,
	text,
} from "./story-helpers"

const matrix = HtmlLocator.role("table", { name: "Vulnerable packages by repository" })
const large = largeOrgOf(NOW, 300)
const PAYMENTS = { repo: PAYMENTS_ID }

describe("security dependencies: scale and scope", () => {
	it("at 300 repositories an opened package lists a page of them, then every one", () =>
		expectScene({ ...large, seed: { expandedPackages: ["npm/axios"] } }, (s) => {
			s.expect(Locator.inside(matrix, button(/^Show all \d+ repositories$/))).toExist()
			s.click(Locator.inside(matrix, button(/^Show all \d+ repositories$/)))
			s.expect(Locator.inside(matrix, button(/^Show all/))).toBeAbsent()
		}))

	it("at 300 repositories the tables render a page at a time", () =>
		expectScene({ ...large, search: { view: "repositories" } }, (s) => {
			s.expect(text("Showing 100 of 300 repositories")).toExist()
			s.click(button("Load more"))
			s.expect(text("Showing 200 of 300 repositories")).toExist()
		}))

	it("an empty upgrade plan does not call an unread repository clean", async () => {
		await expectScene(
			{ repositories: neverScannedOf(NOW), findings: noFindings, search: PAYMENTS },
			(s) => {
				s.expect(text("Not scanned yet, so there is nothing to plan.")).toExist()
				s.expect(text("No open advisories in this repository's latest scan")).toBeAbsent()
			},
		)
		// The fixture's payments scan could not read one lockfile.
		await expectScene({ findings: noFindings, search: PAYMENTS }, (s) =>
			s.expect(text("No open advisories in what the latest scan could read")).toExist(),
		)
	})

	it("the switcher reads the focused repository, even before any scan", () =>
		expectScene({ repositories: neverScannedOf(NOW), findings: noFindings, search: PAYMENTS }, (s) =>
			s.expect(HtmlLocator.role("combobox", { name: "Repository" })).toHaveValue("acme/payments-api"),
		))

	it("re-picking the focused repository does not navigate again", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story({ search: PAYMENTS })
				s.send(Msg.PickedScope({ label: "acme/payments-api" }))
				expect(s.pending).toEqual([])
			}),
		))

	it("a repo in the URL that is not connected shows every repository and leaves the URL", async () => {
		await expectRun(
			Effect.gen(function* () {
				const s = yield* story({ search: { repo: "gone" } })
				s.subscription('unknown-repository:"gone"', Msg.FoundUnknownRepository()).expectExact(
					Navigate,
				)
				expect(navigated(s)).toEqual({
					url: hrefOf(AppRoute.SecurityDependencies({ search: {} })),
					isReplace: true,
				})
			}),
		)
		await expectScene({ search: { repo: "gone" } }, (page) => {
			page.expect(text("Upgrade plan")).toBeAbsent()
			page.expect(text("tokio")).toExist()
			page.expect(text("axios")).toExist()
		})
	})
})

describe("security dependencies: Scan now", () => {
	it("Scan now requests a scan, then shows it queued and polls until a newer scan finishes", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS_ID })).expectExact(ScanRepository)
				s.resolve(ScanRepository, { queued: true }).expectExact(ShowToast)
				expect(argsOf(s)).toMatchObject({ type: "success", title: "Scan queued" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.pendingScans).toHaveLength(1)
				s.subscription("scan-poll:true", Msg.TickedScanPoll({ nowMs: NOW + 5_000 })).expectExact(
					PollDependencyRepositories,
				)
				s.resolve(PollDependencyRepositories, Component.noop)
				s.loaded("repositories", repositoriesOf(NOW))
				expect(s.model.pendingScans).toHaveLength(1)
				s.subscription("scan-poll:true", Msg.TickedScanPoll({ nowMs: NOW + 10_000 })).expectExact(
					PollDependencyRepositories,
				)
				s.resolve(PollDependencyRepositories, Component.noop)
				s.loaded("repositories", rescannedOf(NOW))
				s.subscription('scan-settled:"1:0"', Msg.SettledScans()).expectExact(
					RefreshDependencyFindings,
				)
				s.resolve(RefreshDependencyFindings, Component.noop)
				expect(s.model.pendingScans).toEqual([])
				s.loaded("findings", findingsOf(NOW))
			}),
		))

	it("a scan nobody here asked for is polled while it runs, and its findings read once it settles", () =>
		expectRun(
			Effect.gen(function* () {
				const done = repositoriesOf(NOW)
				const running = {
					...done,
					repositories: Arr.map(done.repositories, (repository) =>
						repository.id === PAYMENTS_ID && repository.latestScan !== null
							? {
									...repository,
									latestScan: {
										...repository.latestScan,
										status: "running" as const,
										startedAt: NOW,
									},
								}
							: repository,
					),
				}
				const s = yield* story({ repositories: running })
				s.send(Msg.SawRunningScans())
				s.subscription("scan-poll:true", Msg.TickedScanPoll({ nowMs: NOW + 5_000 })).expectExact(
					PollDependencyRepositories,
				)
				s.resolve(PollDependencyRepositories, Component.noop)
				s.loaded("repositories", done)
				s.send(Msg.SawRunningScans()).expectExact(RefreshDependencyFindings)
				s.resolve(RefreshDependencyFindings, Component.noop)
				s.loaded("findings", findingsOf(NOW))
			}),
		))

	it("a second press while the request is in flight asks for nothing", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story({ seed: { requestingScans: [PAYMENTS_ID] } })
				s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS_ID }))
				expect(s.pending).toEqual([])
			}),
		))

	it("a queued scan shows on its button", () =>
		expectScene(
			{
				search: PAYMENTS,
				seed: {
					pendingScans: [{ repositoryId: PAYMENTS_ID, requestedAtMs: NOW, previousScanId: null }],
				},
			},
			(s) => s.expect(button("Scan queued")).toBeDisabled(),
		))

	it("a scan still being requested is not called late by another one's poll", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story({
					seed: {
						requestingScans: [PAYMENTS_ID],
						pendingScans: [
							{ repositoryId: REPOSITORY_IDS.web, requestedAtMs: NOW, previousScanId: null },
						],
					},
				})
				s.subscription("scan-poll:true", Msg.TickedScanPoll({ nowMs: NOW + 10_000 })).expectExact(
					PollDependencyRepositories,
				)
				s.resolve(PollDependencyRepositories, Component.noop)
			}),
		))

	it("a pending scan stops polling after two minutes, and says no result came", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story({
					seed: {
						pendingScans: [
							{ repositoryId: PAYMENTS_ID, requestedAtMs: NOW, previousScanId: null },
						],
					},
				})
				s.subscription("scan-poll:true", Msg.TickedScanPoll({ nowMs: NOW + 121_000 })).expectExact(
					ShowToast,
				)
				expect(argsOf(s)).toMatchObject({ title: "No scan result yet" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.pendingScans).toEqual([])
				expect(s.pending).toEqual([])
			}),
		))

	it("a scan that runs out while the repositories cannot be read still says no result came", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* Story.make(
					seededDependenciesPage({
						pendingScans: [
							{ repositoryId: PAYMENTS_ID, requestedAtMs: NOW, previousScanId: null },
						],
					}),
					props(),
				)
				s.loaded("clock", NOW)
				s.loaded("grants", ENGINEER)
				s.loadFailed("repositories", toLoadFailure(new Error("down")))
				s.loaded("findings", noFindings)
				s.subscription("scan-poll:true", Msg.TickedScanPoll({ nowMs: NOW + 121_000 })).expectExact(
					ShowToast,
				)
				expect(argsOf(s)).toMatchObject({
					title: "No scan result yet",
					description:
						"The repository may still be queued. If nothing shows up, check that Maple can read it on GitHub.",
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a refused scan says why and lets Scan now be pressed again", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* story()
				const failure = toLoadFailure(new DependencyScanPersistenceError({ message: "down" }))
				s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS_ID })).expectExact(ScanRepository)
				s.fail(ScanRepository, failure).expectExact(ShowToast)
				expect(argsOf(s)).toMatchObject({ type: "error" })
				s.resolve(ShowToast, Component.noop)
				s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS_ID })).expectExact(ScanRepository)
				s.fail(ScanRepository, failure).expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
			}),
		))
})
