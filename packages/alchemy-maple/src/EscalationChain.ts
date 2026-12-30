import * as Effect from "effect/Effect"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

/** Who a step notifies: a `dest_…` destination, a `user_…` member, or whoever is on call. */
export type EscalationTarget =
	| { readonly type: "destination"; readonly destination_id: string }
	| { readonly type: "user"; readonly user_id: string }
	| { readonly type: "schedule"; readonly schedule_id: string }

/** Escalation chain props, in the v2 `POST /v2/alerts/escalation_chains` wire shape. */
export interface EscalationChainProps {
	/** Adopt this existing chain instead of creating one. It cannot change after the first deploy. */
	escalationChainId?: string
	name: string
	description?: string | null
	/** The steps in order. */
	steps: ReadonlyArray<{
		/** Notified together. */
		readonly targets: ReadonlyArray<EscalationTarget>
		/** Minutes to wait for an acknowledgement before the next step. */
		readonly wait_minutes: number
	}>
	/** Extra passes over the whole chain after the first. */
	repeat_count?: number
}

export type EscalationChain = Resource<
	"Maple.EscalationChain",
	EscalationChainProps,
	{
		/** The `esc_…` public ID. */
		escalationChainId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * Who gets notified, in order, until someone acknowledges an incident. Attach it to a
 * `Maple.AlertRule` with `escalation_chain_id` in `thresholds`.
 *
 * @example
 * ```typescript
 * const chain = yield* Maple.EscalationChain("checkout", {
 *   name: "Checkout on-call",
 *   steps: [
 *     { targets: [{ type: "schedule", schedule_id: schedule.onCallScheduleId }], wait_minutes: 10 },
 *     { targets: [{ type: "destination", destination_id: oncall.destinationId }], wait_minutes: 15 },
 *   ],
 * })
 * ```
 */
export const EscalationChain = Resource<EscalationChain>("Maple.EscalationChain")

const body = (props: EscalationChainProps) => declared(props, "escalationChainId")

export const EscalationChainProvider = () =>
	Provider.effect(
		EscalationChain,
		Effect.map(MapleApi, (api) =>
			lifecycle<EscalationChainProps, EscalationChain["Attributes"]>(api, {
				collection: "/v2/alerts/escalation_chains",
				notFound: MapleErrorTags.escalationChainNotFound,
				idKey: "escalationChainId",
				body,
				cleared: { description: null, repeat_count: 0 },
				attributes: (wire, configuration) => ({
					escalationChainId: wire.id,
					name: wire.name,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _escalationChainCreateBody = body
