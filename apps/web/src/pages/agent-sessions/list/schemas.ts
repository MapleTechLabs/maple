/** The sessions list's row, page, facet and distribution schemas, and its range filters and facets. */
import { AiSessionDistribution, AiSessionFacetItem, AiSessionListItem } from "@maple/domain/http"
import { Schema } from "effect"
import type { RangeUnit } from "@maple/views/kit/filters/range-format"

export type SessionRow = typeof AiSessionListItem.Type

/** One `listAiSessions` page: its rows and how many sessions the server ranked for it. */
export const SessionsPage = Schema.Struct({
	data: Schema.Array(AiSessionListItem),
	ranked: Schema.Number,
})
export type SessionsPage = typeof SessionsPage.Type

export const Facets = Schema.Struct({
	vendors: Schema.Array(AiSessionFacetItem),
	services: Schema.Array(AiSessionFacetItem),
	environments: Schema.Array(AiSessionFacetItem),
	models: Schema.Array(AiSessionFacetItem),
	agents: Schema.Array(AiSessionFacetItem),
	tools: Schema.Array(AiSessionFacetItem),
	providers: Schema.Array(AiSessionFacetItem),
	operations: Schema.Array(AiSessionFacetItem),
})
export type Facets = typeof Facets.Type

export const Distributions = Schema.Struct({
	durationMs: AiSessionDistribution,
	cost: AiSessionDistribution,
	totalTokens: AiSessionDistribution,
	llmCalls: AiSessionDistribution,
	toolCalls: AiSessionDistribution,
})
export type Distributions = typeof Distributions.Type

/** The five range sections of the rail. */
export const RangeKey = Schema.Literals(["duration", "cost", "tokens", "llmCalls", "toolCalls"])
export type RangeKey = typeof RangeKey.Type

/** The rail's counted list filters, by their URL param. */
export const ListFacet = Schema.Literals([
	"vendors",
	"services",
	"environments",
	"models",
	"agents",
	"tools",
	"providers",
	"operations",
])
export type ListFacet = typeof ListFacet.Type

/** Each range section's unit. */
export const RANGE_UNITS = {
	duration: "s",
	cost: "usd",
	tokens: "count",
	llmCalls: "count",
	toolCalls: "count",
} as const satisfies Record<RangeKey, RangeUnit>
