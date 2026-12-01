import { readClock } from "@maple/views/data/timing"
import { RepoScanFindingId, RepoScanFindingKind, RepoScanFindingTriageStatus } from "@maple/domain/repo-scan"
import { VcsRepositoryId } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import { Command } from "foldkit"
import { settled } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { readGrants } from "../../../data/session-tenant"
import { Message } from "./model"

// The Secrets and Infrastructure as code tabs' reads and writes on the api Worker. Names start with
// `SecurityApi` (and the clock's and session's with `ReadSecurity`) so the lab drops them.

type Api = typeof MapleInternalApiClient.Service

const call = <A, E, R>(run: (api: Api) => Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const api = yield* MapleInternalApiClient
		return yield* run(api)
	}).pipe(settled)

export const ReadRepoScanClock = readClock("ReadSecurityRepoScanClock", Message.ReadClock)

export const ReadRepoScanGrants = Command.define("ReadSecurityRepoScanGrants", {
	messages: [Message.CompletedReadGrants],
	execute: Effect.map(readGrants, (grants) => Message.CompletedReadGrants({ grants })),
})

export const FetchRepoScanRepositories = Command.define("SecurityApiRepoScanRepositories", {
	args: { key: Schema.String },
	messages: [Message.CompletedFetchRepositories],
	execute: ({ key }) =>
		Effect.map(
			call((api) => api.repoScan.listRepositories()),
			(result) => Message.CompletedFetchRepositories({ key, result }),
		),
})

export const FetchRepoScanFindings = Command.define("SecurityApiRepoScanFindings", {
	args: { key: Schema.String, kind: RepoScanFindingKind },
	messages: [Message.CompletedFetchFindings],
	execute: ({ key, kind }) =>
		Effect.map(
			call((api) => api.repoScan.listFindings({ query: { kind } })),
			(result) => Message.CompletedFetchFindings({ key, result }),
		),
})

export const RequestRepoScan = Command.define("SecurityApiRequestRepoScan", {
	args: { repositoryId: VcsRepositoryId },
	messages: [Message.CompletedScanRequest],
	execute: ({ repositoryId }) =>
		Effect.map(
			call((api) => api.repoScan.scanRepository({ params: { repositoryId } })),
			(result) => Message.CompletedScanRequest({ repositoryId, result }),
		),
})

export const UpdateRepoScanFinding = Command.define("SecurityApiUpdateRepoScanFinding", {
	args: { findingId: RepoScanFindingId, status: RepoScanFindingTriageStatus, reason: Schema.String },
	messages: [Message.CompletedTriage],
	execute: ({ findingId, status, reason }) =>
		Effect.map(
			call((api) =>
				api.repoScan.updateFinding({
					params: { findingId },
					payload: reason === "" ? { status } : { status, reason },
				}),
			),
			(result) => Message.CompletedTriage({ result }),
		),
})
