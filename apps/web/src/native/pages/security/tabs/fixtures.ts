// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The code audit tabs on fixture data, for their tests and lab entries: no API, no writes. */
import {
	SecurityAuditDisabledError,
	SecurityAuditForbiddenError,
	SecurityAuditTargetExistsError,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Effect, Layer, Option, Record as Rec } from "effect"
import {
	findingsOf,
	githubStatusOf,
	RUN_IDS,
	runDetailOf,
	runsOf,
	settingsOf,
	targetsOf,
} from "../../../../lab/security-fixture"
import type { SecurityFindingsSearch, SecurityRunsSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import { GithubStatus } from "../../../queries/integrations"
import {
	GetSecurityLatestRuns,
	GetSecuritySettings,
	ListAllSecurityFindings,
	ListAllSecurityTargetRuns,
	ListSecurityRuns,
	ListSecurityTargets,
} from "../../../queries/security-code"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { CreateSecurityTarget, defaultBranch, StartFirstRun } from "../kit/add-target-form"
import { SaveSecuritySettings } from "../kit/SpendSettingsDialog"
import { SECURITY_NOW_MS, securityFixtureEnvelope, silentAppRequests } from "../fixtures"
import { PollRuns, RefreshFinished, RetryTabs, StartSecurityRun, type Tab } from "./messages"
import { type DialogSeeds, makeTabsPage } from "./TabsPage"

/** What the reads answer: every target audited, no target yet, audits off, or an engineer refused. */
export type TabsAnswers = "loaded" | "empty" | "disabled" | "member"

export type TabsFixture = Readonly<{
	tab: Tab
	answers: TabsAnswers
	findingsSearch?: SecurityFindingsSearch | undefined
	runsSearch?: SecurityRunsSearch | undefined
	isSpendOpen?: boolean | undefined
	/** The Add target dialog open over these form values. */
	addTarget?: DialogSeeds["addTarget"]
}>

const now = SECURITY_NOW_MS

const fixtureData = (answers: TabsAnswers) => {
	const isEmpty = answers === "empty"
	const targets = isEmpty ? { targets: [] } : targetsOf(now)
	const runs = isEmpty ? { runs: [] } : runsOf(now)
	return Layer.mergeAll(
		ReadSessionGrants.toLayer(() => Effect.succeed(answers === "member" ? [] : Policy.allPermissions)),
		ListSecurityTargets.toLayer(() =>
			answers === "disabled"
				? Effect.fail(
						toLoadFailure(
							new SecurityAuditDisabledError({ message: "Security audits are not enabled" }),
						),
					)
				: Effect.succeed(targets),
		),
		ListSecurityRuns.toLayer(() => Effect.succeed(runs)),
		GetSecuritySettings.toLayer(() => Effect.succeed(settingsOf(now))),
		GithubStatus.toLayer(() => Effect.succeed(githubStatusOf())),
		// A member's role is refused every target's findings, each on its own read.
		ListAllSecurityFindings.toLayer(({ targetIds }) =>
			Effect.succeed(
				answers === "member"
					? {
							byTarget: {},
							failed: Rec.fromEntries(
								Arr.map(
									targetIds,
									(id) =>
										[
											id,
											toLoadFailure(
												new SecurityAuditForbiddenError({ message: "Admins only" }),
											),
										] as const,
								),
							),
						}
					: {
							byTarget: Rec.fromEntries(
								Arr.map(targetIds, (id) => [id, findingsOf(now, id)] as const),
							),
							failed: {},
						},
			),
		),
		ListAllSecurityTargetRuns.toLayer(({ targetIds }) =>
			Effect.succeed(
				Rec.fromEntries(
					Arr.map(
						targetIds,
						(id) => [id, { runs: Arr.filter(runs.runs, (run) => run.targetId === id) }] as const,
					),
				),
			),
		),
		// Only the fixture's named runs have a detail, as the lab answered them.
		GetSecurityLatestRuns.toLayer(({ runIds }) =>
			Effect.succeed(
				Rec.fromEntries(
					Arr.flatMap(runIds, (id) =>
						Arr.some(Rec.values(RUN_IDS), (named) => named === id)
							? [[id, runDetailOf(now, id)] as const]
							: [],
					),
				),
			),
		),
		RetryTabs.toLayer(() => Effect.void),
		PollRuns.toLayer(() => Effect.void),
		RefreshFinished.toLayer(() => Effect.void),
		StartSecurityRun.toLayer(() => Effect.never),
		CreateSecurityTarget.toLayer(() => Effect.never),
		StartFirstRun.toLayer(() => Effect.never),
		SaveSecuritySettings.toLayer(() => Effect.never),
	)
}

/** Every service the page needs, app requests dropped. */
export const tabsFixtureLayer = (fixture: TabsFixture) =>
	Layer.mergeAll(fixtureData(fixture.answers), silentAppRequests)

/** The page as the fixture opens it: the clock read, a dialog open when it asks for one. */
export const tabsFixturePage = (fixture: TabsFixture) =>
	makeTabsPage(
		{
			nowMs: now,
			isAddTargetOpen: fixture.addTarget !== undefined,
			isSpendOpen: fixture.isSpendOpen === true,
		},
		{ addTarget: fixture.addTarget },
	)

/** The page on fixtures with the real app requests and the fixtures' clock, for the shell lab's island. */
export const tabsIslandFixturePage = (fixture: TabsFixture) =>
	makeTabsPage(
		{
			nowMs: now,
			isAddTargetOpen: fixture.addTarget !== undefined,
			isSpendOpen: fixture.isSpendOpen === true,
		},
		{ addTarget: fixture.addTarget },
		true,
	).pipe(Component.provide([fixtureData(fixture.answers), ...appRequestsLayer]))

export const tabsFixtureProps = (
	fixture: TabsFixture,
	envelope: NativePageEnvelope = securityFixtureEnvelope("org_lab"),
) => ({
	...envelope,
	tab: fixture.tab,
	findingsSearch: fixture.findingsSearch ?? {},
	runsSearch: fixture.runsSearch ?? {},
})

/** The branch Add target fills in for a repository of the fixture installation. */
const branchOf = (fullName: string) =>
	Field.init(
		Option.match(
			Arr.findFirst(githubStatusOf().repositories, (repo) => repo.fullName === fullName),
			{ onNone: () => "", onSome: defaultBranch },
		),
	)

const overview = (answers: TabsAnswers = "loaded"): TabsFixture => ({ tab: "overview", answers })

/** Each state the page draws, as the lab and the baselines name it. */
export const TABS_STATES: ReadonlyArray<readonly [string, TabsFixture]> = [
	["overview", overview()],
	["empty", overview("empty")],
	["not-enabled", overview("disabled")],
	[
		"add-target",
		{
			...overview(),
			addTarget: {
				repository: "acme/payments-api",
				branch: branchOf("acme/payments-api"),
				scopePaths: ["services/payments/src", "packages/auth"],
			},
		},
	],
	[
		"add-target-invalid",
		{
			...overview(),
			addTarget: {
				scopeDraft: Field.changedValue(Field.init(), "../secrets"),
				validation: "deepseek/deepseek-v4.1-flash-1017:nitro",
				isSubmitted: true,
			},
		},
	],
	[
		"add-target-exists",
		{
			...overview(),
			addTarget: {
				repository: "acme/api-gateway",
				branch: branchOf("acme/api-gateway"),
				isSubmitted: true,
				failure: toLoadFailure(new SecurityAuditTargetExistsError({ message: "exists" })),
			},
		},
	],
	["spend-and-models", { ...overview(), isSpendOpen: true }],
	["findings", { tab: "findings", answers: "loaded" }],
	["findings-fixed", { tab: "findings", answers: "loaded", findingsSearch: { status: "fixed" } }],
	["findings-member", { tab: "findings", answers: "member" }],
	["runs", { tab: "runs", answers: "loaded" }],
]
