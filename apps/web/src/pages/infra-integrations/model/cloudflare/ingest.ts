import { type CloudflareIngestPhase, cloudflareIngestPhase } from "./ingest-phase"
import type { Status, Usage } from "./data"

/** Null without a usable connection. */
export const ingestPhaseOf = (
	status: Status | null,
	usage: Usage | null,
	nowMs: number,
): CloudflareIngestPhase | null =>
	status !== null && status.connected ? cloudflareIngestPhase(status, usage, nowMs) : null
