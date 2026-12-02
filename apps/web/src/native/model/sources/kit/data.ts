import { V2Source } from "@maple/domain/http/v2"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { Effect, Schema } from "effect"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { readThrough } from "../../../../data/read-cache"
import { type RequestKey, requestKey } from "@maple/views/data/request-key"
import { MapleApiV2Client } from "../../../../platform/api-clients"

// The sources list and the detail page's usage and retrieve reads, through the read cache.

const PAGE_LIMIT = 100

/**
 * The list is dropped once no page reads it; one second after a release covers a route swap
 * between two source pages.
 */
export const SOURCES_LIST_IDLE_TTL_MS = 1_000

export const SourceList = Schema.Array(V2Source)

/** The list's request-key input, as `sourcesListKey` builds it. */
export const SOURCES_LIST_INPUT = { query: { limit: PAGE_LIMIT } } as const

export const sourcesListKey = (orgId: string): RequestKey =>
	requestKey(orgId, "sources.list", SOURCES_LIST_INPUT)

/** Every page of the org's sources, straight from the API. */
export const listSourcePages = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	return yield* collectV2Pages((cursor) =>
		client.sources.list({
			query: { limit: PAGE_LIMIT, ...(cursor !== undefined ? { cursor } : undefined) },
		}),
	)
})

/** Every page of the org's sources. */
export const loadSources = (key: RequestKey, refresh: boolean) =>
	readThrough(
		{ key, idleTtlMs: SOURCES_LIST_IDLE_TTL_MS, schema: SourceList, refresh },
		listSourcePages,
	).pipe(Effect.mapError(toLoadFailure))

/** Every source's volume over the last 24 hours, straight from the API. */
export const readSourcesUsage = Effect.flatMap(MapleApiV2Client, (client) => client.sources.usageSummary({}))

/** The toasts a resume answers with, wherever it was clicked. */
export const RESUME_COPY = {
	success: "Source resumed. Takes effect within a minute.",
	error: "Couldn't resume source",
} as const
