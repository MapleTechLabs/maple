import { Schema, Array as Arr, Record as Rec, Option } from "effect"
import * as Effect from "effect/Effect"
import { deepEqual, isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { covers, findManaged, refuseReplacingAdopted } from "./lifecycle"
import { listAll, MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

export type UptimeMonitorKind = "http" | "tcp" | "dns" | "multistep" | "heartbeat"

/**
 * Uptime monitor props, in the v2 `POST /v2/uptime_monitors` wire shape. The
 * monitor's kind is `config.type`; changing it replaces the monitor.
 */
export interface UptimeMonitorProps {
	/**
	 * Adopt this existing `upm_…` monitor instead of creating one. Optional props left out are reset
	 * to their defaults, `destination_ids` included; `interval_seconds` and `failures_to_down` are kept. It cannot change after the first deploy.
	 */
	monitorId?: string
	name: string
	/**
	 * The check, as documented at `/v2/docs`, e.g.
	 * `{ type: "http", url: "https://api.example.com/health" }` or
	 * `{ type: "heartbeat", schedule: { type: "interval", seconds: 3600 }, grace_seconds: 300 }`.
	 */
	config: { readonly type: UptimeMonitorKind } & Record<string, unknown>
	/** Seconds between checks, 30 to 3600. */
	interval_seconds?: number
	/** Failed checks in a row before the monitor is down, 1 to 10. */
	failures_to_down?: number
	/** The service the monitor belongs to. */
	service_name?: string | null
	/** Whether checks run. Defaults to `true`. */
	enabled?: boolean
	/** `dest_…` IDs notified when the monitor goes down or recovers. */
	destination_ids?: ReadonlyArray<string>
}

export type UptimeMonitor = Resource<
	"Maple.UptimeMonitor",
	UptimeMonitorProps,
	{
		/** The `upm_…` public ID; reference it from a `Maple.StatusPage` component's `monitor_id`. */
		monitorId: string
		name: string
		kind: string
		/** Heartbeats only: the URL your job pings. */
		heartbeatUrl: string | null
		/** The alert rule that delivers this monitor's notifications. */
		alertRuleId: string | null
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * An HTTP, TCP, DNS, multi-step or heartbeat uptime monitor.
 *
 * @example
 * ```typescript
 * const api = yield* Maple.UptimeMonitor("api", {
 *   name: "API health",
 *   config: { type: "http", url: "https://api.example.com/health" },
 * })
 * ```
 */
export const UptimeMonitor = Resource<UptimeMonitor>("Maple.UptimeMonitor")

const WireMonitor = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	kind: Schema.String,
	config: Schema.Record(Schema.String, Schema.Unknown),
	interval_seconds: Schema.Number,
	failures_to_down: Schema.Number,
	service_name: Schema.NullOr(Schema.String),
	enabled: Schema.Boolean,
	destination_ids: Schema.Array(Schema.String),
	heartbeat_url: Schema.NullOr(Schema.String),
	alert_rule_id: Schema.NullOr(Schema.String),
})
type WireMonitor = typeof WireMonitor.Type
const decodeWireMonitor = Schema.decodeUnknownEffect(WireMonitor)

/** The update body. Removing an optional prop clears it; unset timings keep the API's. */
const desiredBody = (props: UptimeMonitorProps): Record<string, unknown> =>
	Rec.filter(
		{
			name: props.name,
			config: props.config,
			interval_seconds: props.interval_seconds,
			failures_to_down: props.failures_to_down,
			service_name: props.service_name ?? null,
			enabled: props.enabled ?? true,
			destination_ids: props.destination_ids ?? [],
		},
		(value) => value !== undefined,
	)

const createBody = (props: UptimeMonitorProps) => ({
	...desiredBody(props),
	kind: props.config.type,
})

const toAttributes = (observed: WireMonitor, props?: UptimeMonitorProps) => {
	const seen = { ...observed }
	return {
		monitorId: observed.id,
		name: observed.name,
		kind: observed.kind,
		heartbeatUrl: observed.heartbeat_url,
		alertRuleId: observed.alert_rule_id,
		configuration: Rec.fromEntries(
			Arr.map(Rec.keys(props === undefined ? { name: 1 } : desiredBody(props)), (key) => [
				key,
				seen[key as keyof typeof seen],
			]),
		),
	}
}

export const UptimeMonitorProvider = () =>
	Provider.effect(
		UptimeMonitor,
		Effect.gen(function* () {
			const api = yield* MapleApi
			const fetch = (monitorId: string) =>
				api
					.get(`/v2/uptime_monitors/${encodeURIComponent(monitorId)}`)
					.pipe(Effect.flatMap(decodeWireMonitor))
			const find = (props: UptimeMonitorProps | undefined, deployed: string | undefined) =>
				findManaged(fetch, MapleErrorTags.uptimeMonitorNotFound, props?.monitorId, deployed)
			return {
				stables: ["monitorId" as const],
				diff: Effect.fn(function* ({ news, olds, output }) {
					if (!isResolved(news)) return undefined
					// The kind cannot change server-side.
					if (
						output !== undefined &&
						news.monitorId === undefined &&
						news.config.type !== output.kind
					)
						return { action: "replace" } as const
					if (olds !== undefined && !deepEqual(olds, news, { stripNullish: true })) {
						return { action: "update", stables: ["monitorId"] } as const
					}
					return undefined
				}),
				reconcile: Effect.fn(function* ({ news, olds, output }) {
					let observed = yield* find(news, output?.monitorId)
					if (observed !== undefined && observed.kind !== news.config.type) {
						return yield* refuseReplacingAdopted(observed.id, "config.type")
					}
					if (observed === undefined) {
						observed = yield* api
							.post("/v2/uptime_monitors", createBody(news))
							.pipe(Effect.flatMap(decodeWireMonitor))
					} else if (
						// A changed prop is sent whole: `covers` cannot see a config key that was removed.
						olds === undefined ||
						!deepEqual(olds, news, { stripNullish: true }) ||
						!covers(desiredBody(news), observed)
					) {
						observed = yield* api
							.patch(`/v2/uptime_monitors/${observed.id}`, desiredBody(news))
							.pipe(Effect.flatMap(decodeWireMonitor))
					}
					return toAttributes(observed, news)
				}),
				delete: Effect.fn(function* ({ output }) {
					yield* api
						.delete(`/v2/uptime_monitors/${output.monitorId}`)
						.pipe(Effect.catchTag(MapleErrorTags.uptimeMonitorNotFound, () => Effect.void))
				}),
				read: Effect.fn(function* ({ output, olds }) {
					// Without an output nothing is owned yet: a failed adoption must not make a destroy delete the object.
					if (output === undefined) return undefined
					const observed = yield* find(olds, output.monitorId)
					return Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(observed), (observed) =>
							toAttributes(observed, olds),
						),
					)
				}),
				list: Effect.fn(function* () {
					const items = yield* listAll(api, "/v2/uptime_monitors")
					return yield* Effect.forEach(items, (item) =>
						Effect.map(decodeWireMonitor(item), (observed) => toAttributes(observed)),
					)
				}),
			}
		}),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _uptimeMonitorCreateBody = createBody
