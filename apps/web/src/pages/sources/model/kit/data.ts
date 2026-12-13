import { V2Source } from "@maple/domain/http/v2"
import { collectV2Pages } from "@maple/web-data/lib/v2-pagination"
import { Effect, Schema, Option } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"

// The sources list and the detail page's usage and retrieve reads, through the app's query cache.

const PAGE_LIMIT = 100

export const SourceList = Schema.Array(V2Source)

/** Every page of the org's sources, straight from the API. */
export const listSourcePages = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	return yield* collectV2Pages((cursor) =>
		client.sources.list({
			query: {
				limit: PAGE_LIMIT,
				...Option.match(Option.fromUndefinedOr(cursor), {
					onNone: () => undefined,
					onSome: (cursor) => ({ cursor }),
				}),
			},
		}),
	)
})

/** Every source's volume over the last 24 hours, straight from the API. */
export const readSourcesUsage = Effect.flatMap(MapleApiV2Client, (client) => client.sources.usageSummary({}))

/** The toasts a resume answers with, wherever it was clicked. */
export const RESUME_COPY = {
	success: "Source resumed. Takes effect within a minute.",
	error: "Couldn't resume source",
} as const
