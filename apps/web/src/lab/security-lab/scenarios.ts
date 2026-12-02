import { labAiCardGate } from "../ai-card-gate-flag"
import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import {
	DependencyScanPersistenceError,
	type DependencyFindingsResponse,
	type DependencyScanRepositoriesResponse,
} from "@maple/domain/http"
import { Result, Schema, Array as Arr, String as Str } from "effect"
import type { Command } from "foldkit"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PageContext } from "../../page/contract"
import * as DependenciesPage from "../../page/security/dependencies/model"
import * as DependenciesUpdate from "../../page/security/dependencies/update"
import * as TelemetryPage from "../../page/security/telemetry/model"
import * as TelemetryUpdate from "../../page/security/telemetry/update"
import type { Resources } from "../../platform/resources"
import { AppRoute } from "../../route"
import type { SecurityDependenciesSearch } from "../../route/search"
import {
	cleanRepositoriesOf,
	FINDING_IDS,
	findingsOf as dependencyFindingsOf,
	largeOrgOf,
	manyRepositoriesOf,
	neverScannedOf,
	noFindings,
	noRepositories,
	PAYMENTS_ID,
	repositoriesOf,
} from "../security-dependencies-fixture"
import { emptyExposureOf, exposureOf, runtimesOf } from "../security-telemetry-fixture"

// Every Security Center state the lab renders, built by sending each page the fixture answers its
// own requests would get. API Commands are dropped; dialog and select Commands still run.

export const SCENARIOS = [
	"exposure",
	"exposure-empty",
	"runtimes",
	"dependencies",
	"dependencies-finding",
	"dependencies-repository",
	"dependencies-advisories",
	"dependencies-repository-advisories",
	"dependencies-many",
	"dependencies-large",
	"dependencies-large-advisories",
	"dependencies-large-repository",
	"dependencies-repositories",
	"dependencies-clean",
	"dependencies-never-scanned",
	"dependencies-no-github",
	"dependencies-error",
	"dependencies-loading",
] as const
export const Scenario = Schema.Literals(SCENARIOS)
export type Scenario = typeof Scenario.Type

export const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab"),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasSecurityPosture: true,
	...labAiCardGate(),
}

type Step<M, Msg> = Readonly<{ model: M; commands: ReadonlyArray<Command.Command<Msg, never, Resources>> }>

/** Commands that leave the page (API, session, clock) are the lab's to answer, not the browser's. */
export const isLocalCommand = (command: { readonly name: string }): boolean =>
	!Str.startsWith("SecurityApi")(command.name) && !Str.startsWith("ReadSecurity")(command.name)

const fold = <M, Msg>(
	start: Step<M, Msg>,
	update: (
		model: M,
		message: Msg,
	) => { model: M; commands?: ReadonlyArray<Command.Command<Msg, never, Resources>> },
	messages: ReadonlyArray<(model: M) => Msg>,
): Step<M, Msg> =>
	Arr.reduce(
		messages,
		{ model: start.model, commands: Arr.filter(start.commands, isLocalCommand) } satisfies Step<M, Msg>,
		(step: Step<M, Msg>, toMessage): Step<M, Msg> => {
			const next = update(step.model, toMessage(step.model))
			return {
				model: next.model,
				commands: [...step.commands, ...Arr.filter(next.commands ?? [], isLocalCommand)],
			}
		},
	)

type TelemetryStep = Step<TelemetryPage.Model, TelemetryPage.Message>
const T = TelemetryPage.Message

const telemetry = (
	route: Parameters<typeof TelemetryUpdate.init>[0],
	nowMs: number,
	answer: (model: TelemetryPage.Model) => TelemetryPage.Message,
): TelemetryStep => {
	const entered = TelemetryUpdate.init(route, context)
	return fold<TelemetryPage.Model, TelemetryPage.Message>(
		{ model: entered.model, commands: entered.commands ?? [] },
		(model, message) => TelemetryUpdate.update(model, message, context),
		[() => T.ReadClock({ nowMs }), answer],
	)
}

const exposure = (nowMs: number, data: TelemetryPage.Exposure): TelemetryStep =>
	telemetry(AppRoute.SecurityExposure(), nowMs, (model) =>
		T.CompletedFetchExposure({ key: model.exposure.key ?? "", result: Result.succeed(data) }),
	)

type DependenciesStep = Step<DependenciesPage.Model, DependenciesPage.Message>
const D = DependenciesPage.Message

type DependencyAnswers = Readonly<{
	repositories: DependencyScanRepositoriesResponse | "failed"
	findings: DependencyFindingsResponse
}>

const dependencies = (
	nowMs: number,
	answers: DependencyAnswers | null,
	then: ReadonlyArray<(model: DependenciesPage.Model) => DependenciesPage.Message> = [],
	search: SecurityDependenciesSearch = {},
): DependenciesStep => {
	const entered = DependenciesUpdate.init(AppRoute.SecurityDependencies({ search }), context)
	return fold<DependenciesPage.Model, DependenciesPage.Message>(
		{ model: entered.model, commands: entered.commands ?? [] },
		(model, message) => DependenciesUpdate.update(model, message, context),
		[
			() => D.ReadClock({ nowMs }),
			() => D.CompletedReadGrants({ grants: Policy.allPermissions }),
			...(answers === null
				? []
				: [
						(model: DependenciesPage.Model) =>
							D.CompletedFetchRepositories({
								key: model.repositories.key ?? "",
								result:
									answers.repositories === "failed"
										? Result.fail(
												toLoadFailure(
													new DependencyScanPersistenceError({
														message: "Dependency scans are unavailable",
													}),
												),
											)
										: Result.succeed(answers.repositories),
							}),
						(model: DependenciesPage.Model) =>
							D.CompletedFetchFindings({
								key: model.findings.key ?? "",
								result: Result.succeed(answers.findings),
							}),
					]),
			...then,
		],
	)
}

export type Built =
	| Readonly<{ _tag: "Telemetry"; step: TelemetryStep }>
	| Readonly<{ _tag: "Dependencies"; step: DependenciesStep }>

export const build = (scenario: Scenario, nowMs: number): Built => {
	switch (scenario) {
		case "exposure":
			return { _tag: "Telemetry", step: exposure(nowMs, exposureOf(nowMs)) }
		case "exposure-empty":
			return { _tag: "Telemetry", step: exposure(nowMs, emptyExposureOf()) }
		case "runtimes":
			return {
				_tag: "Telemetry",
				step: telemetry(AppRoute.SecurityRuntimes(), nowMs, (model) =>
					T.CompletedFetchRuntimes({
						key: model.runtimes.key ?? "",
						result: Result.succeed(runtimesOf(nowMs)),
					}),
				),
			}
		case "dependencies":
			return { _tag: "Dependencies", step: populatedDependencies(nowMs) }
		case "dependencies-finding":
			return {
				_tag: "Dependencies",
				step: populatedDependencies(nowMs, [
					() => D.ClickedFinding({ findingId: FINDING_IDS.axios }),
				]),
			}
		case "dependencies-repository":
			return { _tag: "Dependencies", step: populatedDependencies(nowMs, [], { repo: PAYMENTS_ID }) }
		case "dependencies-advisories":
			return { _tag: "Dependencies", step: populatedDependencies(nowMs, [], { view: "advisories" }) }
		case "dependencies-repository-advisories":
			return {
				_tag: "Dependencies",
				step: populatedDependencies(nowMs, [], { repo: PAYMENTS_ID, view: "advisories" }),
			}
		case "dependencies-many":
			return { _tag: "Dependencies", step: dependencies(nowMs, manyRepositoriesOf(nowMs)) }
		case "dependencies-large":
			return { _tag: "Dependencies", step: dependencies(nowMs, largeOrgOf(nowMs, 300)) }
		case "dependencies-large-repository":
			// acme/notifications-188, the riskiest of the 300.
			return {
				_tag: "Dependencies",
				step: dependencies(nowMs, largeOrgOf(nowMs, 300), [], {
					repo: "a0000000-0000-4000-8000-0000000000bc",
				}),
			}
		case "dependencies-large-advisories":
			return {
				_tag: "Dependencies",
				step: dependencies(nowMs, largeOrgOf(nowMs, 300), [], { view: "advisories" }),
			}
		case "dependencies-repositories":
			return { _tag: "Dependencies", step: populatedDependencies(nowMs, [], { view: "repositories" }) }
		case "dependencies-clean":
			return {
				_tag: "Dependencies",
				step: dependencies(nowMs, {
					repositories: cleanRepositoriesOf(nowMs),
					findings: {
						...dependencyFindingsOf(nowMs),
						findings: Arr.filter(
							dependencyFindingsOf(nowMs).findings,
							(finding) => finding.status !== "open",
						),
					},
				}),
			}
		case "dependencies-never-scanned":
			return {
				_tag: "Dependencies",
				step: dependencies(nowMs, { repositories: neverScannedOf(nowMs), findings: noFindings }),
			}
		case "dependencies-no-github":
			return {
				_tag: "Dependencies",
				step: dependencies(nowMs, { repositories: noRepositories, findings: noFindings }),
			}
		case "dependencies-error":
			return {
				_tag: "Dependencies",
				step: dependencies(nowMs, { repositories: "failed", findings: noFindings }),
			}
		case "dependencies-loading":
			return { _tag: "Dependencies", step: dependencies(nowMs, null) }
	}
}

const populatedDependencies = (
	nowMs: number,
	then: ReadonlyArray<(model: DependenciesPage.Model) => DependenciesPage.Message> = [],
	search: SecurityDependenciesSearch = {},
): DependenciesStep =>
	dependencies(
		nowMs,
		{ repositories: repositoriesOf(nowMs), findings: dependencyFindingsOf(nowMs) },
		then,
		search,
	)
