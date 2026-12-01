import {
	SecurityFindingLinearIssueRequest,
	SecurityFindingTicketUnlinkRequest,
	SecurityFindingPolicy,
	type SecurityFindingsListRequest,
	SecurityFindingTrackingRequest,
} from "@maple/domain/http"
import { readClock } from "@maple/views/data/timing"
import { Effect, Schema } from "effect"
import { Command } from "foldkit"
import { settleTo } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { SecurityAllFindingsSearch } from "../../../route/search"
import { listRequestOf } from "./derive"
import { Message } from "./model"

// All findings' reads on the api Worker. Names start with `SecurityApi` (and the clock's with
// `ReadSecurity`) so the lab drops them.

export const PAGE_LIMIT = 50

export const ReadFindingsClock = readClock("ReadSecurityFindingsClock", Message.ReadClock)

const listFindings = (request: SecurityFindingsListRequest) =>
	Effect.flatMap(MapleInternalApiClient, (api) => api.securityFindings.list({ payload: request }))

export const FetchFirstPage = Command.define("SecurityApiFindingsFirstPage", {
	args: { key: Schema.String, search: SecurityAllFindingsSearch },
	messages: [Message.CompletedFetchFirstPage],
	execute: ({ key, search }) =>
		listFindings({ ...listRequestOf(search), limit: PAGE_LIMIT }).pipe(
			settleTo((result) => Message.CompletedFetchFirstPage({ key, result })),
		),
})

export const FetchNextPage = Command.define("SecurityApiFindingsNextPage", {
	args: {
		key: Schema.String,
		generation: Schema.Number,
		search: SecurityAllFindingsSearch,
		offset: Schema.Number,
	},
	messages: [Message.CompletedFetchNextPage],
	execute: ({ key, generation, search, offset }) =>
		listFindings({ ...listRequestOf(search), limit: PAGE_LIMIT, offset }).pipe(
			settleTo((result) => Message.CompletedFetchNextPage({ key, generation, offset, result })),
		),
})

export const FetchOwners = Command.define("SecurityApiFindingOwners", {
	messages: [Message.CompletedFetchOwners],
	execute: Effect.flatMap(MapleInternalApiClient, (api) => api.securityFindings.owners()).pipe(
		settleTo((result) => Message.CompletedFetchOwners({ result })),
	),
})

export const FetchPolicy = Command.define("SecurityApiFindingPolicy", {
	messages: [Message.CompletedFetchPolicy],
	execute: Effect.flatMap(MapleInternalApiClient, (api) => api.securityFindings.policy()).pipe(
		settleTo((result) => Message.CompletedFetchPolicy({ result })),
	),
})

export const SetTracking = Command.define("SecurityApiSetFindingTracking", {
	args: { rowKey: Schema.String, request: SecurityFindingTrackingRequest },
	messages: [Message.CompletedSetTracking],
	execute: ({ rowKey, request }) =>
		Effect.flatMap(MapleInternalApiClient, (api) =>
			api.securityFindings.setTracking({ payload: request }),
		).pipe(settleTo((result) => Message.CompletedSetTracking({ rowKey, result }))),
})

export const SavePolicy = Command.define("SecurityApiSaveFindingPolicy", {
	args: { policy: SecurityFindingPolicy },
	messages: [Message.CompletedSavePolicy],
	execute: ({ policy }) =>
		Effect.flatMap(MapleInternalApiClient, (api) =>
			api.securityFindings.updatePolicy({ payload: policy }),
		).pipe(settleTo((result) => Message.CompletedSavePolicy({ result }))),
})

export const FetchLinear = Command.define("SecurityApiFindingLinear", {
	messages: [Message.CompletedFetchLinear],
	execute: Effect.flatMap(MapleInternalApiClient, (api) => api.securityFindings.linear()).pipe(
		settleTo((result) => Message.CompletedFetchLinear({ result })),
	),
})

export const CreateLinearIssue = Command.define("SecurityApiCreateLinearIssue", {
	args: { rowKey: Schema.String, request: SecurityFindingLinearIssueRequest },
	messages: [Message.CompletedCreateTicket],
	execute: ({ rowKey, request }) =>
		Effect.flatMap(MapleInternalApiClient, (api) =>
			api.securityFindings.createLinearIssue({ payload: request }),
		).pipe(settleTo((result) => Message.CompletedCreateTicket({ rowKey, result }))),
})

export const UnlinkTicket = Command.define("SecurityApiUnlinkTicket", {
	args: { rowKey: Schema.String, request: SecurityFindingTicketUnlinkRequest },
	messages: [Message.CompletedUnlinkTicket],
	execute: ({ rowKey, request }) =>
		Effect.flatMap(MapleInternalApiClient, (api) =>
			api.securityFindings.unlinkTicket({ payload: request }),
		).pipe(settleTo((result) => Message.CompletedUnlinkTicket({ rowKey, result }))),
})
