import { IntegrationsPersistenceError, RepoScanForbiddenError } from "@maple/domain/http"
import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Result, Schema } from "effect"
import { Message, Model } from "../../page/security/repo-scan/model"
import * as RepoScan from "../../page/security/repo-scan/update"
import { context, isLocalCommand } from "./scenarios"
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
} from "../security-repo-scan-fixture"

// `/lab/security-repo-scan?kind=secret|misconfiguration&state=<state>`: the Secrets and
// Infrastructure as code pages over fixtures, in the real shell. API Commands are dropped.

export const STATES = [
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
const State = Schema.Literals(STATES)
type State = typeof State.Type
export const isState = Schema.is(State)
const Kind = Schema.Literals(["secret", "misconfiguration"])
export const isKind = Schema.is(Kind)

const failure = (state: State) =>
	state === "forbidden"
		? toLoadFailure(new RepoScanForbiddenError({ message: "Missing security:manage" }))
		: toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" }))

const answersOf = (state: State, kind: RepoScanFindingKind, nowMs: number) => {
	const findings = kind === "secret" ? secretsOf(nowMs) : misconfigurationsOf(nowMs)
	switch (state) {
		case "populated":
			return { repositories: Result.succeed(repositoriesOf(nowMs)), findings: Result.succeed(findings) }
		case "clean":
			return {
				repositories: Result.succeed(cleanRepositoriesOf(nowMs)),
				findings: Result.succeed(noFindings),
			}
		case "partial":
			return { repositories: Result.succeed(partialScansOf(nowMs)), findings: Result.succeed(findings) }
		case "no-sandbox":
			return { repositories: Result.succeed(noSandboxOf(nowMs)), findings: Result.succeed(findings) }
		case "unscanned":
			return { repositories: Result.succeed(unscannedOf(nowMs)), findings: Result.succeed(noFindings) }
		case "not-connected":
			return { repositories: Result.succeed(noRepositories), findings: Result.succeed(noFindings) }
		case "forbidden":
		case "error":
			return { repositories: Result.fail(failure(state)), findings: Result.succeed(noFindings) }
		case "disabled":
		case "loading":
			return null
	}
}

export const param = (name: string): string | null =>
	Option.getOrNull(Option.fromNullishOr(new URLSearchParams(window.location.search).get(name)))

export const Flags = Schema.Struct({ nowMs: Schema.Finite, state: State, kind: Kind })

/** The lab's first model for `flags`, also drawn as the Effect UI port's baselines. */
export const labInit = ({ nowMs, state, kind }: typeof Flags.Type) => {
	const pageContext = { ...context, hasSecurityPosture: state !== "disabled" }
	const started = RepoScan.initFor(kind, pageContext)
	const step = (model: Model, message: Message) => RepoScan.update(model, message, pageContext).model
	const clocked = step(started.model, Message.ReadClock({ nowMs }))
	const answers = answersOf(state, kind, nowMs)
	const model =
		answers === null
			? clocked
			: step(
					step(
						clocked,
						Message.CompletedFetchRepositories({
							key: clocked.repositories.key ?? "",
							result: answers.repositories,
						}),
					),
					Message.CompletedFetchFindings({
						key: clocked.findings.key ?? "",
						result: answers.findings,
					}),
				)
	return { model, commands: Arr.filter(started.commands ?? [], isLocalCommand) }
}
