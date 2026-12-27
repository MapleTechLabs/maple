import * as Effect from "effect/Effect"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun"

export interface OnCallLayer {
	readonly name: string
	/** `user_…` IDs, in rotation order. */
	readonly participants: ReadonlyArray<string>
	/** When one participant hands off to the next. Times are `HH:MM`. */
	readonly rotation:
		| { readonly kind: "daily"; readonly handoff_time: string }
		| { readonly kind: "weekly"; readonly handoff_weekday: Weekday; readonly handoff_time: string }
		| { readonly kind: "custom"; readonly length_hours: number }
	/** RFC 3339: the first participant holds the shift that contains this time. */
	readonly starts_at: string
	/** Limits the layer to weekly windows. */
	readonly restrictions?: ReadonlyArray<{
		readonly weekdays: ReadonlyArray<Weekday>
		readonly start_time: string
		readonly end_time: string
	}>
}

/** On-call schedule props, in the v2 `POST /v2/alerts/oncall_schedules` wire shape. */
export interface OnCallScheduleProps {
	/** Adopt this existing schedule instead of creating one. It cannot change after the first deploy. */
	onCallScheduleId?: string
	name: string
	description?: string | null
	/** IANA time zone the handoffs and restrictions use, e.g. `Europe/Berlin`. */
	time_zone: string
	/** The layers, bottom first: a later one wins wherever it has someone on call. */
	layers: ReadonlyArray<OnCallLayer>
}

export type OnCallSchedule = Resource<
	"Maple.OnCallSchedule",
	OnCallScheduleProps,
	{
		/** The `onc_…` public ID. */
		onCallScheduleId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * An on-call rotation. Overrides are managed in Maple.
 *
 * @example
 * ```typescript
 * const schedule = yield* Maple.OnCallSchedule("checkout", {
 *   name: "Checkout",
 *   time_zone: "Europe/Berlin",
 *   layers: [
 *     {
 *       name: "Primary",
 *       participants: ["user_2abc…", "user_2def…"],
 *       rotation: { kind: "weekly", handoff_weekday: "mon", handoff_time: "09:00" },
 *       starts_at: "2027-01-04T08:00:00Z",
 *     },
 *   ],
 * })
 * ```
 */
export const OnCallSchedule = Resource<OnCallSchedule>("Maple.OnCallSchedule")

const body = (props: OnCallScheduleProps) => declared(props, "onCallScheduleId")

export const OnCallScheduleProvider = () =>
	Provider.effect(
		OnCallSchedule,
		Effect.map(MapleApi, (api) =>
			lifecycle<OnCallScheduleProps, OnCallSchedule["Attributes"]>(api, {
				collection: "/v2/alerts/oncall_schedules",
				notFound: MapleErrorTags.onCallScheduleNotFound,
				idKey: "onCallScheduleId",
				body,
				cleared: { description: null },
				attributes: (wire, configuration) => ({
					onCallScheduleId: wire.id,
					name: wire.name,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _onCallScheduleCreateBody = body
