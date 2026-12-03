/** Where the web build's client source maps go, relative to the repo root: outside the deployed assets. */
export const WEB_SOURCE_MAPS_DIR = "apps/web/.maple/sourcemaps/client"

/** A brand's build's maps. Maple keeps {@link WEB_SOURCE_MAPS_DIR}; the other builds sit beside it. */
export const webSourceMapsDir = (brand: string): string =>
	brand === "maple" ? WEB_SOURCE_MAPS_DIR : `apps/web/.maple/sourcemaps/client-${brand}`
