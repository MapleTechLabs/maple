import { brandIdOf } from "@maple/domain/brand"

/**
 * The `service.name` the dashboard's browser telemetry reports. The deploy uploads its source maps
 * under the same name (`alchemy.run.ts`), so error stacks match them by service and release.
 */
export const WEB_SERVICE_NAME = "maple-web"

/**
 * The `service.name`s a build reports under: Maple keeps its own, so its dashboards, alerts and
 * source maps are unchanged; the Safesight build reports apart, so the two never share a service.
 */
export const serviceNamesOf = (brand: string | undefined) =>
	brandIdOf(brand) === "safesight"
		? { browser: "safesight-web", worker: "safesight-web-worker" }
		: { browser: WEB_SERVICE_NAME, worker: "maple-web-worker" }

export const SERVICE_NAMES = serviceNamesOf(import.meta.env.VITE_BRAND)
