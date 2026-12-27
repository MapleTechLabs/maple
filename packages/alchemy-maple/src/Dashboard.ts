import { Schema, Array as Arr, Record as Rec, Option } from "effect"
import * as Effect from "effect/Effect"
import { deepEqual, isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { listAll, MapleApi } from "./MapleApi"
import { MapleDashboardIdentityError, MapleErrorTags } from "./errors"
import type { DashboardData } from "./DashboardData"
import type { Providers } from "./Providers"

/**
 * Dashboard props, authored in the v2 wire shape (snake_case, exactly as
 * documented at `/v2/docs`) and typed by the API's own dashboard schemas
 * (see `DashboardData`).
 */
export interface DashboardProps extends DashboardData {
	/**
	 * Adopt this existing dashboard (`dash_…` or its UUID) instead of creating a dashboard.
	 * It must exist, and cannot be changed after this resource is deployed.
	 * Omit it to let Alchemy create and remember a new dashboard.
	 */
	dashboardId?: string
}

export type Dashboard = Resource<
	"Maple.Dashboard",
	DashboardProps,
	{
		/** The `dash_…` public ID. */
		dashboardId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration?: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A Maple dashboard managed through the public v2 API.
 *
 * @example
 * ```typescript
 * const dash = yield* Maple.Dashboard("service-health", {
 *   name: "Service health",
 *   widgets: [...],
 * })
 * ```
 */
export const Dashboard = Resource<Dashboard>("Maple.Dashboard")

/** Decode just the wire fields the provider stores/compares. */
const WireDashboard = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	tags: Schema.Array(Schema.String),
	time_range: Schema.Record(Schema.String, Schema.Unknown),
	widgets: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
	// Optional, unlike its siblings: an IaC client has its own release cadence and
	// routinely runs against a Maple API older than itself. A required field here
	// would make `alchemy deploy` fail to decode every dashboard served by a
	// deployment that predates sections. `drifted` reads it as `[]` when absent,
	// which is what such an API means anyway.
	sections: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
	variables: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
	refresh_interval_seconds: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
const decodeWireDashboard = Schema.decodeUnknownEffect(WireDashboard)

/** The request body for create/update: exactly the props the user set. */
const desiredBody = (props: DashboardProps) => ({
	name: props.name,
	...Option.match(Option.fromUndefinedOr(props.description), {
		onNone: () => undefined,
		onSome: (description) => ({ description }),
	}),
	...Option.match(Option.fromUndefinedOr(props.tags), {
		onNone: () => undefined,
		onSome: (tags) => ({ tags }),
	}),
	...Option.match(Option.fromUndefinedOr(props.time_range), {
		onNone: () => undefined,
		onSome: (time_range) => ({ time_range }),
	}),
	...Option.match(Option.fromUndefinedOr(props.widgets), {
		onNone: () => undefined,
		onSome: (widgets) => ({ widgets }),
	}),
	...Option.match(Option.fromUndefinedOr(props.sections), {
		onNone: () => undefined,
		onSome: (sections) => ({ sections }),
	}),
	...Option.match(Option.fromUndefinedOr(props.variables), {
		onNone: () => undefined,
		onSome: (variables) => ({ variables }),
	}),
	...Option.match(Option.fromUndefinedOr(props.refresh_interval_seconds), {
		onNone: () => undefined,
		onSome: (refresh_interval_seconds) => ({ refresh_interval_seconds }),
	}),
})

/** Compare only the fields the user declared against the observed wire object. */
const drifted = (props: DashboardProps, observed: typeof WireDashboard.Type): boolean => {
	const body = desiredBody(props) as Record<string, unknown>
	// An API that predates sections omits the key entirely; treat that as "no
	// groups" so declaring `sections: []` doesn't read as perpetual drift.
	const seen: Record<string, unknown> = {
		...(observed as Record<string, unknown>),
		sections: observed.sections ?? [],
	} satisfies Record<string, unknown>
	return Arr.some(Rec.keys(body), (key) => !deepEqual(body[key], seen[key], { stripNullish: true }))
}

const toAttributes = (
	observed: typeof WireDashboard.Type,
	props: DashboardProps = { name: observed.name },
) => {
	const seen = { ...observed, sections: observed.sections ?? [] }
	return {
		dashboardId: observed.id,
		name: observed.name,
		configuration: Rec.fromEntries(
			// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.keys would need a cast
			Arr.map(Object.keys(desiredBody(props)), (key) => [key, seen[key as keyof typeof seen]]),
		),
	}
}

export const DashboardProvider = () =>
	Provider.effect(
		Dashboard,
		Effect.gen(function* () {
			const api = yield* MapleApi
			return {
				stables: ["dashboardId" as const],
				diff: Effect.fn(function* ({ news, olds, output }) {
					// Populate snapshots for resources deployed by older provider versions.
					if (output && output.configuration === undefined) return { action: "update" } as const
					if (!isResolved(news)) return undefined
					if (olds !== undefined && !deepEqual(olds, news, { stripNullish: true })) {
						return { action: "update", stables: ["dashboardId"] } as const
					}
					return undefined
				}),
				reconcile: Effect.fn(function* ({ news, output }) {
					let observed: typeof WireDashboard.Type | undefined
					const dashboardId = news.dashboardId ?? output?.dashboardId
					if (dashboardId !== undefined) {
						const fetched = yield* api
							.get(`/v2/dashboards/${encodeURIComponent(dashboardId)}`)
							.pipe(
								Effect.catchTag(MapleErrorTags.dashboardNotFound, (error) =>
									news.dashboardId !== undefined ? Effect.fail(error) : Effect.undefined,
								),
							)
						if (fetched !== undefined) observed = yield* decodeWireDashboard(fetched)
					}
					// Compared by the ID the API answers with, since it also accepts raw UUIDs.
					if (
						observed !== undefined &&
						output !== undefined &&
						observed.id !== output.dashboardId
					) {
						return yield* new MapleDashboardIdentityError({
							message:
								"A managed dashboard's ID cannot be changed; declare a separate resource.",
							dashboardId: output.dashboardId,
							requestedId: observed.id,
						})
					}

					if (observed === undefined) {
						const created = yield* api.post("/v2/dashboards", desiredBody(news))
						observed = yield* decodeWireDashboard(created)
					} else if (drifted(news, observed)) {
						const updated = yield* api.patch(`/v2/dashboards/${observed.id}`, desiredBody(news))
						observed = yield* decodeWireDashboard(updated)
					}

					return toAttributes(observed, news)
				}),
				delete: Effect.fn(function* ({ output }) {
					yield* api
						.delete(`/v2/dashboards/${output.dashboardId}`)
						.pipe(Effect.catchTag(MapleErrorTags.dashboardNotFound, () => Effect.void))
				}),
				read: Effect.fn(function* ({ output, olds }) {
					// Without an output nothing is owned yet: a failed adoption must not make a destroy delete the object.
					if (output === undefined) return undefined
					const dashboardId = olds.dashboardId ?? output.dashboardId
					const fetched = yield* api
						.get(`/v2/dashboards/${encodeURIComponent(dashboardId)}`)
						.pipe(
							Effect.catchTag(MapleErrorTags.dashboardNotFound, (error) =>
								olds.dashboardId !== undefined ? Effect.fail(error) : Effect.undefined,
							),
						)
					if (fetched === undefined) return undefined
					const decoded = yield* decodeWireDashboard(fetched)
					return toAttributes(decoded, olds)
				}),
				list: Effect.fn(function* () {
					const items = yield* listAll(api, "/v2/dashboards")
					return yield* Effect.forEach(items, (item) =>
						Effect.map(decodeWireDashboard(item), (observed) => toAttributes(observed)),
					)
				}),
			}
		}),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _dashboardCreateBody = desiredBody
