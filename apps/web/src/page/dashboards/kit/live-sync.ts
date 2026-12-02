// The dashboards pages' live-sync fallback: the bounded wait on the shape stream before an HTTP
// snapshot stands in (drawn by the native `SnapshotBanner`).

/** How long a live read may load before the HTTP snapshot stands in. */
export const COLLECTION_LOAD_TIMEOUT_MS = 10_000
