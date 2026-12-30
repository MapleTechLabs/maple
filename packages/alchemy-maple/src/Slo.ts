import { Record as Rec } from "effect"
import * as Effect from "effect/Effect"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { clearDropped, declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

/** SLO props, in the v2 `POST /v2/slos` wire shape. */
export interface SloProps {
	/** Adopt this existing SLO instead of creating one. It cannot change after the first deploy. */
	sloId?: string
	name: string
	description?: string | null
	service_name: string
	/** Only count these `deployment.environment` values. */
	environments?: ReadonlyArray<string>
	/** What counts as a good request. */
	sli:
		| { readonly type: "availability" }
		| {
				readonly type: "latency"
				readonly threshold_ms: 50 | 100 | 250 | 500 | 1000 | 2500 | 5000 | 10000
		  }
	/** Share of good requests to keep, e.g. `99.9`. */
	target_percent: number
	/** Rolling window. Defaults to 30. */
	window_days?: 7 | 28 | 30
	/** Burn rate alerts. What you leave out keeps the value set in Maple; `enabled` starts as `true`. */
	alerting?: {
		readonly enabled?: boolean
		/** `dest_…` IDs paged on a fast burn. */
		readonly critical_destination_ids?: ReadonlyArray<string>
		/** `dest_…` IDs notified on a slow burn. */
		readonly warning_destination_ids?: ReadonlyArray<string>
	}
}

export type Slo = Resource<
	"Maple.Slo",
	SloProps,
	{
		/** The `slo_…` public ID. */
		sloId: string
		name: string
		/** The alert rule that evaluates the burn rate. */
		alertRuleId: string | null
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A service level objective with burn rate alerts.
 *
 * @example
 * ```typescript
 * yield* Maple.Slo("checkout", {
 *   name: "Checkout availability",
 *   service_name: "checkout",
 *   sli: { type: "availability" },
 *   target_percent: 99.9,
 *   alerting: { critical_destination_ids: [oncall.destinationId] },
 * })
 * ```
 */
export const Slo = Resource<Slo>("Maple.Slo")

// The API keeps a destination list that is left out, so one that was removed is sent empty.
const body = (props: SloProps, olds?: SloProps): Record<string, unknown> => {
	const alerting = {
		...clearDropped(olds?.alerting, props.alerting ?? {}, {
			critical_destination_ids: [],
			warning_destination_ids: [],
		}),
		...declared(props.alerting ?? {}),
	}
	return {
		...declared(props, "sloId"),
		...(Rec.keys<string, unknown>(alerting).length === 0 ? undefined : { alerting }),
	}
}

export const SloProvider = () =>
	Provider.effect(
		Slo,
		Effect.map(MapleApi, (api) =>
			lifecycle<SloProps, Slo["Attributes"]>(api, {
				collection: "/v2/slos",
				notFound: MapleErrorTags.sloNotFound,
				idKey: "sloId",
				body,
				cleared: {
					description: null,
					environments: [],
					window_days: 30,
				},
				attributes: (wire, configuration) => ({
					sloId: wire.id,
					name: wire.name,
					alertRuleId: typeof wire.alert_rule_id === "string" ? wire.alert_rule_id : null,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _sloCreateBody = body
