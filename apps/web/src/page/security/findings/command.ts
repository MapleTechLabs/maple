import type { SecurityFindingsListRequest } from "@maple/domain/http"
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
