import { Number as Num, Schema, String as Str } from "effect"

/**
 * `ChargeCategory` of the zero row the sync writes for a day a pull returned nothing for. It is
 * not a charge: it only gives the day a newer pull version, and every cost read leaves it out.
 */
export const COST_EMPTY_DAY_CATEGORY = "none"

/** Which money column a read sums: what was invoiced, or with upfront commitments spread over their term. */
export const CostMetric = Schema.Literals(["billed", "effective"])
export type CostMetric = typeof CostMetric.Type

/** What a cost read can group and filter by. `service` is the telemetry service a resource resolves to. */
export const CostDimension = Schema.Literals([
	"provider",
	"account",
	"cloud_service",
	"service_category",
	"usage_type",
	"region",
	"resource",
	"service",
])
export type CostDimension = typeof CostDimension.Type

/** Providers Maple reads cost from. One literal per built adapter. */
export const CostProvider = Schema.Literals([
	"aws",
	"openrouter",
	"github",
	"vercel",
	"cloudflare",
	"planetscale",
	"anthropic",
	"openai",
	"gcp",
	"morph",
])
export type CostProvider = typeof CostProvider.Type

/** `billed`: the provider reported the money. `estimated`: usage times list price. */
export const CostBasis = Schema.Literals(["billed", "estimated"])
export type CostBasis = typeof CostBasis.Type

/**
 * What kind of charge a row is, after FOCUS `ChargeCategory`. `unknown`: the source does not split
 * charge types, so the row may net credits and purchases into usage.
 */
export const CostChargeCategory = Schema.Literals([
	"usage",
	"purchase",
	"tax",
	"credit",
	"adjustment",
	"unknown",
])
export type CostChargeCategory = typeof CostChargeCategory.Type

/** Values per dimension a cost read may narrow to; the query inlines them, so both sizes are capped. */
export const COST_FILTER_MAX_VALUES = 50
export const COST_FILTER_MAX_VALUE_LENGTH = 300

const CostFilterValues = Schema.Array(
	Schema.String.check(Schema.isMaxLength(COST_FILTER_MAX_VALUE_LENGTH)),
).check(Schema.isMaxLength(COST_FILTER_MAX_VALUES))

/** One optional value list per `CostDimension`; an empty or missing list does not narrow. */
export const CostFilters = Schema.Struct({
	provider: Schema.optionalKey(CostFilterValues),
	account: Schema.optionalKey(CostFilterValues),
	cloud_service: Schema.optionalKey(CostFilterValues),
	service_category: Schema.optionalKey(CostFilterValues),
	usage_type: Schema.optionalKey(CostFilterValues),
	region: Schema.optionalKey(CostFilterValues),
	resource: Schema.optionalKey(CostFilterValues),
	service: Schema.optionalKey(CostFilterValues),
} satisfies Record<CostDimension, Schema.Top>)
export type CostFilters = typeof CostFilters.Type

/**
 * The field of a cost row a service link matches, most specific first: a row takes the service of
 * its resource's link, else of its cloud service's, else of its account's.
 */
export const CostLinkMatch = Schema.Literals(["resource", "cloud_service", "account"])
export type CostLinkMatch = typeof CostLinkMatch.Type

/** Links an org can hold. Each one is inlined into every read that groups or filters by service. */
export const COST_SERVICE_LINKS_MAX = 500

/**
 * The most an org's links may take in a read's SQL, escaped (`costServiceLinkBytes`): 96 KiB, so
 * with the filters a read also inlines it stays well under ClickHouse's 256 KiB `max_query_size`.
 */
export const COST_SERVICE_LINKS_MAX_BYTES = Num.multiply(96, 1024)

/**
 * The longest service name a link takes, in UTF-8 bytes. With `COST_SERVICE_LINKS_MAX` values of
 * `COST_FILTER_MAX_VALUE_LENGTH` bytes, it keeps a read's inlined links under ClickHouse's 256 KiB
 * `max_query_size`, which counts bytes.
 */
export const COST_SERVICE_NAME_MAX_LENGTH = 120

const utf8 = new TextEncoder()

/**
 * The bytes `text` takes as a ClickHouse string literal in Maple's compiled SQL: UTF-8, after the
 * query builder's escaping (`\\` and `'` take a byte more, `;` and `__PARAM_` three more).
 */
export const sqlLiteralBytes = (text: string): number =>
	Num.sum(
		Num.sum(
			Num.decrement(
				Num.sum(
					Num.decrement(Num.sum(utf8.encode(text).length, Str.split("\\")(text).length)),
					Str.split("'")(text).length,
				),
			),
			Num.multiply(3, Num.decrement(Str.split(";")(text).length)),
		),
		Num.multiply(3, Num.decrement(Str.split("__PARAM_")(text).length)),
	)

/**
 * A link's text: at most `maxBytes` once escaped into the SQL, and no NUL, which Postgres `text`
 * cannot hold. Counted as the query is, so the links' share of `max_query_size` is bounded.
 */
export const costLinkText = (maxBytes: number) =>
	Schema.makeFilter(
		(text: string) =>
			(!Str.includes("\u0000")(text) && sqlLiteralBytes(text) <= maxBytes) ||
			`Expected at most ${maxBytes} bytes of text once escaped, with no NUL character`,
	)

/** What one link takes in a read's SQL: its value and service as escaped literals, quotes and separators. */
export const costServiceLinkBytes = (link: Readonly<{ value: string; serviceName: string }>): number =>
	Num.sum(Num.sum(sqlLiteralBytes(link.value), sqlLiteralBytes(link.serviceName)), 8)

/** A telemetry service as `cost_daily` and the trace tables name it. */
export const CostServiceName = Schema.Trim.check(
	Schema.isMinLength(1),
	costLinkText(COST_SERVICE_NAME_MAX_LENGTH),
)

/** What a cost read applies: rows whose `match` field is `value` belong to `serviceName`. */
export const CostServiceLinkRule = Schema.Struct({
	match: CostLinkMatch,
	value: Schema.String,
	serviceName: Schema.String,
})
export type CostServiceLinkRule = typeof CostServiceLinkRule.Type

/** An ISO 4217 code as the providers bill it. The query inlines it, so nothing else gets through. */
export const CostCurrency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u))
