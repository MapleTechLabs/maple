import * as Effect from "effect/Effect"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

/** Maintenance window props, in the v2 `POST /v2/alerts/maintenance_windows` wire shape. */
export interface MaintenanceWindowProps {
	/** Adopt this existing window instead of creating one. It cannot change after the first deploy. */
	maintenanceWindowId?: string
	name: string
	reason?: string | null
	/** Which alerts it covers. */
	matchers: {
		readonly rule_ids?: ReadonlyArray<string>
		readonly tags?: ReadonlyArray<string>
		readonly services?: ReadonlyArray<string>
		readonly environments?: ReadonlyArray<string>
	}
	/** Once, between two RFC 3339 times, or every week from `start_time` (`HH:MM`). */
	schedule:
		| { readonly type: "once"; readonly starts_at: string; readonly ends_at: string }
		| {
				readonly type: "weekly"
				readonly time_zone: string
				readonly days: ReadonlyArray<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun">
				readonly start_time: string
				readonly duration_minutes: number
		  }
	/** Defaults to `true`. */
	enabled?: boolean
}

export type MaintenanceWindow = Resource<
	"Maple.MaintenanceWindow",
	MaintenanceWindowProps,
	{
		/** The `mw_…` public ID. */
		maintenanceWindowId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A planned window that holds back alert notifications, once or every week.
 *
 * @example
 * ```typescript
 * yield* Maple.MaintenanceWindow("database", {
 *   name: "Weekend database maintenance",
 *   matchers: { services: ["postgres"] },
 *   schedule: {
 *     type: "weekly",
 *     time_zone: "Europe/Berlin",
 *     days: ["sat"],
 *     start_time: "02:00",
 *     duration_minutes: 90,
 *   },
 * })
 * ```
 */
export const MaintenanceWindow = Resource<MaintenanceWindow>("Maple.MaintenanceWindow")

const body = (props: MaintenanceWindowProps) => declared(props, "maintenanceWindowId")

export const MaintenanceWindowProvider = () =>
	Provider.effect(
		MaintenanceWindow,
		Effect.map(MapleApi, (api) =>
			lifecycle<MaintenanceWindowProps, MaintenanceWindow["Attributes"]>(api, {
				collection: "/v2/alerts/maintenance_windows",
				notFound: MapleErrorTags.maintenanceWindowNotFound,
				idKey: "maintenanceWindowId",
				body,
				cleared: { reason: null, enabled: true },
				attributes: (wire, configuration) => ({
					maintenanceWindowId: wire.id,
					name: wire.name,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _maintenanceWindowCreateBody = body
