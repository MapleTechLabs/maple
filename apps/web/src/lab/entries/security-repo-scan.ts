import { IntegrationsPersistenceError, RepoScanForbiddenError } from "@maple/domain/http"
import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Option, Result, Schema } from "effect"
import { Command } from "foldkit"
import { breadcrumbsOf } from "../../page/security/kit/layout"
import { Message, Model } from "../../page/security/repo-scan/model"
import * as RepoScan from "../../page/security/repo-scan/update"
import { view } from "../../page/security/repo-scan/view"
import { context, isLocalCommand } from "../security-lab/scenarios"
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
import { defineShellLab } from "../shell-lab"

// `/lab/security-repo-scan?kind=secret|misconfiguration&state=<state>`: the Secrets and
// Infrastructure as code pages over fixtures, in the real shell. API Commands are dropped.

const STATES = [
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
const isState = Schema.is(State)
const Kind = Schema.Literals(["secret", "misconfiguration"])
const isKind = Schema.is(Kind)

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

const param = (name: string): string | null =>
	Option.getOrNull(Option.fromNullishOr(new URLSearchParams(window.location.search).get(name)))

const Flags = Schema.Struct({ nowMs: Schema.Finite, state: State, kind: Kind })

export const lab = defineShellLab("Security repository scans", {
	Model,
	Message,
	Flags,
	flags: Effect.all({
		nowMs: Clock.currentTimeMillis,
		state: Effect.sync(() => {
			const state = param("state")
			return isState(state) ? state : "populated"
		}),
		kind: Effect.sync(() => {
			const kind = param("kind")
			return isKind(kind) ? kind : "secret"
		}),
	}),
	init: ({ nowMs, state, kind }) => {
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
	},
	update: (model, message) => {
		const next = RepoScan.update(model, message, context)
		return {
			model: next.model,
			commands: Command.mapMessages(Arr.filter(next.commands ?? [], isLocalCommand), (child) => child),
		}
	},
	view: (model, h) =>
		h.submodel({
			slotId: "security-repo-scan-lab",
			model,
			view,
			viewInputs: { context: { ...context, hasSecurityPosture: model.isEnabled } },
			toParentMessage: (message) => message,
		}),
	currentPath: (model) => (model.kind === "secret" ? "/security/secrets" : "/security/iac"),
	breadcrumbs: (model) => breadcrumbsOf(model.kind === "secret" ? "secrets" : "iac"),
})
