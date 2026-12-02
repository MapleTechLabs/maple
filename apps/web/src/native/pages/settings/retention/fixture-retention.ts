/** The Retention tab's fixtures: a managed policy with one source that keeps logs longer. */
import { encodePublicId, PublicIdPrefixes, V2RetentionPolicy } from "@maple/domain/http/v2"
import type { RetentionDays } from "@maple/domain/retention"
import { Schema } from "effect"

const DEFAULTS = { traces: 30, logs: 30, metrics: 90, sessions: 30, events: 365, profiles: 14 }
const NOTHING_SET = { traces: null, logs: null, metrics: null, sessions: null, events: null, profiles: null }
export const RETENTION_SOURCE_UUID = "4f0d7c2e-8a51-4b6e-9c1d-2a7e5b3f9d10"
export const RETENTION_SOURCE_ID = encodePublicId(PublicIdPrefixes.source, RETENTION_SOURCE_UUID)

export const retentionPolicy = (
	options: Readonly<{
		logs?: RetentionDays | null
		storage?: "managed" | "own_warehouse"
		hasSource?: boolean
	}> = {},
) =>
	Schema.decodeSync(V2RetentionPolicy)({
		object: "retention_policy",
		storage: options.storage ?? "managed",
		periods: [3, 7, 14, 30, 60, 90, 180, 365, 730],
		defaults: DEFAULTS,
		organization: {
			set: { ...NOTHING_SET, logs: options.logs ?? null },
			days: { ...DEFAULTS, logs: options.logs ?? 30 },
		},
		read_horizon_days: { ...DEFAULTS, logs: 180 },
		sources:
			options.hasSource === false
				? []
				: [
						{
							source_id: RETENTION_SOURCE_UUID,
							set: { ...NOTHING_SET, logs: 180 },
							days: { ...DEFAULTS, logs: 180 },
						},
					],
	})

export const retentionSources = () => [{ id: RETENTION_SOURCE_UUID, name: "checkout-api" }]
