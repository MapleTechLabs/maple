import { Option, Schema, Array as Arr, Record as Rec } from "effect"
import * as Effect from "effect/Effect"
import { deepEqual, isResolved } from "alchemy/Diff"
import { Unowned } from "alchemy/AdoptPolicy"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { clearDropped } from "./lifecycle"
import { listAll, MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"
import type { ExclusiveVariant } from "./variants"
import {
	canAdoptRule,
	ownershipError,
	ownershipTags,
	ownsRule,
	ruleOwnerTags,
	ruleTags,
} from "./AlertRuleOwnership"

export type AlertSignalType =
	| "error_rate"
	| "p95_latency"
	| "p99_latency"
	| "apdex"
	| "throughput"
	| "builder_query"
	| "raw_query"

export type AlertComparator = "gt" | "gte" | "lt" | "lte" | "eq" | "neq" | "between" | "not_between"

/** Fields every alert rule takes, whatever it measures and wherever it looks. */
interface RuleBaseProps {
	/** Rule name — unique per organization. */
	name: string
	window_minutes: number
	/** Only evaluate these `deployment.environment` values. */
	environments?: string[]
	/** How often the rule runs: 1, 5, 10, 15, 30 or 60. Unset uses Maple's default schedule. */
	evaluation_interval_minutes?: number | null
	notes?: string | null
	enabled?: boolean
	/** Up to 19 user tags; `alchemy:` tags are reserved for stack ownership. */
	tags?: string[]
	minimum_sample_count?: number
	consecutive_breaches_required?: number
	/** Fire on `consecutive_breaches_required` breaches out of this many evaluations instead of in a row. */
	breaches_out_of?: number | null
	consecutive_healthy_required?: number
	renotify_interval_minutes?: number
	apdex_threshold_ms?: number | null
	/** Count a window with no data as a breach instead of skipping it. */
	alert_on_no_data?: boolean
	notification_template?: Record<string, unknown> | null
}

/** One severity of a rule that has its own threshold per severity. */
export interface AlertThreshold {
	severity: "warning" | "critical"
	value: number
	/** Upper bound, for `between` and `not_between`. */
	upper?: number | null
	/** The value to cross back over before this severity clears. */
	recovery_value?: number | null
	destination_ids: string[]
	/** The `esc_…` chain an incident starts, from `Maple.EscalationChain`. */
	escalation_chain_id?: string | null
}

/** One severity: `between` and `not_between` need `threshold_upper`, which no other comparator takes. */
type SingleThreshold = {
	severity: "warning" | "critical"
	/** Error rates are 0–1 ratios. */
	threshold: number
	/** `dest_…` IDs — pass `destination.destinationId` outputs from `Maple.AlertDestination`. */
	destination_ids: string[]
} & (
	| { comparator: "between" | "not_between"; threshold_upper: number }
	| {
			comparator: Exclude<AlertComparator, "between" | "not_between">
			threshold_upper?: null
	  }
)

/** The comparison: one severity, or `thresholds` with one entry per severity. */
type Comparison = SingleThreshold | { comparator: AlertComparator; thresholds: AlertThreshold[] }

/**
 * Which services a signal other than `builder_query` and `raw_query` reads:
 * the named ones; all of them, grouped (each group its own incident); all of
 * them grouped by `service.name` minus some; or all of them, ungrouped
 * (`group_by` `[]` and `["none"]` group nothing). A grouped rule that alerts
 * on no data fires for a group that stops reporting. Leaving a field out clears
 * it, as `null` and `[]` do.
 */
type Scope =
	| { service_names: string[]; group_by?: null; exclude_service_names?: [] }
	| { group_by: [] | ["none"]; service_names?: []; exclude_service_names?: [] }
	| { group_by: string[]; service_names?: []; exclude_service_names?: [] }
	| { group_by: ["service.name"]; exclude_service_names: string[]; service_names?: [] }
	| { service_names?: []; group_by?: null; exclude_service_names?: [] }

/**
 * What the rule measures. `builder_query` takes its draft, which carries its
 * own scope, so the API drops `service_names` and `exclude_service_names`.
 * `raw_query` takes its SQL, which returns its own groups, so it reads no
 * services and groups by none. Every other signal takes neither.
 */
type Measure =
	| ({
			signal_type: Exclude<AlertSignalType, "builder_query" | "raw_query">
			query_builder_draft?: null
			raw_query_sql?: null
			raw_query_reducer?: null
	  } & Scope)
	| {
			signal_type: "builder_query"
			/** Opaque query-builder draft (verbatim passthrough). */
			query_builder_draft: Record<string, unknown>
			raw_query_sql?: null
			raw_query_reducer?: null
			group_by?: string[] | null
	  }
	| {
			signal_type: "raw_query"
			raw_query_sql: string
			raw_query_reducer?: "identity" | "sum" | "avg" | "min" | "max" | null
			query_builder_draft?: null
			service_names?: []
			group_by?: null
			exclude_service_names?: []
	  }

/**
 * Alert rule props, authored in the v2 wire shape — mirrors
 * `POST /v2/alerts/rules`. Discriminated so that a combination the API
 * rejects fails to type-check instead of failing the deploy: by `signal_type`
 * for the query fields, by scope for `service_names`, `group_by` and
 * `exclude_service_names`, by `comparator` for `threshold_upper`, and by
 * `thresholds` against the single-severity fields.
 */
export type AlertRuleProps = ExclusiveVariant<RuleBaseProps & Comparison & Measure>

export type AlertRule = Resource<
	"Maple.AlertRule",
	AlertRuleProps,
	{
		/** The `alrt_…` public ID. */
		ruleId: string
		name: string
		enabled: boolean
		/** Observed declared fields and ownership tags, used by Alchemy sync. */
		configuration?: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A Maple alert rule managed through the public v2 API. Reference the
 * destinations it notifies by their `dest_…` IDs — typically outputs of
 * `Maple.AlertDestination` resources, which Alchemy resolves and orders
 * automatically.
 *
 * @example
 * ```typescript
 * const oncall = yield* Maple.AlertDestination("oncall", { ... })
 * yield* Maple.AlertRule("checkout-errors", {
 *   name: "Checkout error rate",
 *   severity: "critical",
 *   signal_type: "error_rate",
 *   comparator: "gt",
 *   threshold: 0.05,
 *   window_minutes: 5,
 *   destination_ids: [oncall.destinationId],
 * })
 * ```
 */
export const AlertRule = Resource<AlertRule>("Maple.AlertRule")

const WireRule = Schema.StructWithRest(
	Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		enabled: Schema.Boolean,
		tags: Schema.Array(Schema.String),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
)
const decodeWireRule = Schema.decodeUnknownEffect(WireRule)

/**
 * Fields the API validates together. PATCH keeps any field it is not sent, so
 * an undeclared one goes out as its default, or a field dropped from props
 * would outlive the deploy and clash with the ones that replaced it.
 */
const scopeDefaults = {
	service_names: [],
	exclude_service_names: [],
	group_by: null,
	alert_on_no_data: false,
} satisfies Partial<Record<keyof AlertRuleProps, unknown>>

/** The create/update body: the props the user declared, plus scope defaults. */
const desiredBody = (props: AlertRuleProps): Record<string, unknown> => ({
	...scopeDefaults,
	// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
	...Rec.fromEntries(Arr.filter(Object.entries(props), ([, value]) => value !== undefined)),
	// PATCH keeps the chain of a severity that leaves it out.
	...Option.match(Option.fromUndefinedOr(props.thresholds), {
		onNone: () => undefined,
		onSome: (thresholds) => ({
			thresholds: Arr.map(thresholds, (tier) => ({
				...tier,
				escalation_chain_id: tier.escalation_chain_id ?? null,
			})),
		}),
	}),
})

/** What a PATCH needs on top of the body for props declared before and dropped since. */
const droppedBody = (olds: AlertRuleProps | undefined, news: AlertRuleProps): Record<string, unknown> => ({
	...clearDropped(olds, news, {
		environments: [],
		evaluation_interval_minutes: null,
		breaches_out_of: null,
	}),
	// PATCH refuses the single-severity fields on a rule with two severities.
	...(olds?.thresholds !== undefined && news.thresholds === undefined
		? {
				thresholds: [
					{
						severity: news.severity,
						value: news.threshold,
						upper: news.threshold_upper ?? null,
						destination_ids: news.destination_ids,
						escalation_chain_id: null,
					},
				],
			}
		: undefined),
})

/** Wire drift compare: declared fields vs the observed wire rule. */
const drifted = (body: Record<string, unknown>, observed: Record<string, unknown>): boolean => {
	return Arr.some(Rec.keys(body), (key) => !deepEqual(body[key], observed[key], { stripNullish: true }))
}

const toAttributes = (observed: typeof WireRule.Type, props?: AlertRuleProps) => ({
	ruleId: observed.id,
	name: observed.name,
	enabled: observed.enabled,
	configuration: {
		...Rec.fromEntries(Arr.map(Rec.keys(props ? desiredBody(props) : {}), (key) => [key, observed[key]])),
		// Observe ownership even when the user leaves ordinary tags unmanaged.
		tags: props?.tags === undefined ? ownershipTags(observed.tags) : observed.tags,
	},
})

export const AlertRuleProvider = () =>
	Provider.effect(
		AlertRule,
		Effect.gen(function* () {
			const api = yield* MapleApi

			/** A name locates a candidate; its ownership tags decide whether it is ours. */
			const findByName = (name: string) =>
				Effect.gen(function* () {
					const items = yield* listAll(api, "/v2/alerts/rules")
					const match = Arr.findFirst(
						items,
						(item) =>
							typeof item === "object" &&
							item !== null &&
							(item as { name?: unknown }).name === name,
					)
					return Option.isNone(match) ? undefined : yield* decodeWireRule(match.value)
				})

			return {
				stables: ["ruleId" as const],
				diff: Effect.fn(function* ({ news, olds, output }) {
					// Add snapshots and ownership to resources from pre-tag releases.
					if (output && output.configuration === undefined) return { action: "update" } as const
					if (!isResolved(news)) return undefined
					if (olds !== undefined && !deepEqual(olds, news, { stripNullish: true })) {
						return { action: "update", stables: ["ruleId"] } as const
					}
					return undefined
				}),
				reconcile: Effect.fn(function* ({ news, olds, output, fqn }) {
					const owners = yield* ruleOwnerTags(fqn)
					let observedRaw: unknown
					if (output?.ruleId) {
						observedRaw = yield* api
							.get(`/v2/alerts/rules/${output.ruleId}`)
							.pipe(Effect.catchTag(MapleErrorTags.alertRuleNotFound, () => Effect.undefined))
					}
					if (observedRaw === undefined) {
						const adopted = yield* findByName(news.name)
						if (adopted !== undefined) {
							observedRaw = yield* api.get(`/v2/alerts/rules/${adopted.id}`)
						}
					}

					const current = observedRaw === undefined ? undefined : yield* decodeWireRule(observedRaw)
					// Plan can skip read for unresolved upstream inputs; enforce ownership
					// here too, before any mutation or name-based recovery.
					if (current && !ownsRule(current.tags, owners, output?.ruleId === current.id)) {
						if (!(yield* canAdoptRule(fqn))) return yield* ownershipError(fqn, current.name)
					}
					const body = {
						...(current === undefined ? undefined : droppedBody(olds, news)),
						...desiredBody(news),
						tags: yield* ruleTags(news.tags, current?.tags ?? [], owners[0]),
					}
					if (current === undefined) {
						observedRaw = yield* api.post("/v2/alerts/rules", body)
					} else if (drifted(body, current)) {
						observedRaw = yield* api.patch(`/v2/alerts/rules/${current.id}`, body)
					}

					const observed = yield* decodeWireRule(observedRaw)
					return toAttributes(observed, news)
				}),
				delete: Effect.fn(function* ({ output, fqn, force }) {
					// A previous owner must not delete a rule another stack has adopted.
					if (!force) {
						const fetched = yield* api
							.get(`/v2/alerts/rules/${output.ruleId}`)
							.pipe(Effect.catchTag(MapleErrorTags.alertRuleNotFound, () => Effect.undefined))
						if (fetched === undefined) return
						const current = yield* decodeWireRule(fetched)
						const owners = yield* ruleOwnerTags(fqn)
						if (!ownsRule(current.tags, owners, true)) {
							return yield* ownershipError(fqn, current.name)
						}
					}
					yield* api
						.delete(`/v2/alerts/rules/${output.ruleId}`)
						.pipe(Effect.catchTag(MapleErrorTags.alertRuleNotFound, () => Effect.void))
				}),
				read: Effect.fn(function* ({ olds, output, fqn }) {
					const owners = yield* ruleOwnerTags(fqn)
					const attributes = (observed: typeof WireRule.Type) => {
						const result = toAttributes(observed, olds)
						return ownsRule(observed.tags, owners, output?.ruleId === observed.id)
							? result
							: Unowned(result)
					}
					if (output?.ruleId) {
						const fetched = yield* api
							.get(`/v2/alerts/rules/${output.ruleId}`)
							.pipe(Effect.catchTag(MapleErrorTags.alertRuleNotFound, () => Effect.undefined))
						if (fetched !== undefined) {
							const observed = yield* decodeWireRule(fetched)
							return attributes(observed)
						}
					}
					if (olds?.name !== undefined) {
						const adopted = yield* findByName(olds.name)
						if (adopted !== undefined) return attributes(adopted)
					}
					return undefined
				}),
				list: Effect.fn(function* () {
					const items = yield* listAll(api, "/v2/alerts/rules")
					return yield* Effect.forEach(items, (item) =>
						Effect.map(decodeWireRule(item), (observed) => toAttributes(observed)),
					)
				}),
			}
		}),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _alertRuleCreateBody = desiredBody
