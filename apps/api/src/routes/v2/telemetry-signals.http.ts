import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import type { V2TelemetrySignal, V2TelemetrySignals } from "@maple/domain/http/v2"
import { DateTime, Effect, Array as Arr } from "effect"
import type { SignalPresence, SignalPresenceReport } from "@maple/backend/services/org/SignalPresenceService"
import { SignalPresenceService } from "@maple/backend/services/org/SignalPresenceService"

const toV2Signal = (presence: SignalPresence): V2TelemetrySignal => ({
	object: "telemetry_signal",
	signal: presence.signal,
	status: presence.status,
	count: presence.count,
	first_seen:
		presence.firstSeen === null ? null : DateTime.formatIso(DateTime.makeUnsafe(presence.firstSeen)),
	last_seen: presence.lastSeen === null ? null : DateTime.formatIso(DateTime.makeUnsafe(presence.lastSeen)),
})

const toV2 = (report: SignalPresenceReport): V2TelemetrySignals => ({
	object: "telemetry_signals",
	generated_at: DateTime.formatIso(DateTime.makeUnsafe(report.generatedAt)),
	window_start: DateTime.formatIso(DateTime.makeUnsafe(report.windowStart)),
	window_end: DateTime.formatIso(DateTime.makeUnsafe(report.windowEnd)),
	warehouse_available: report.warehouseAvailable,
	signals: Arr.map(report.signals, toV2Signal),
})

export const HttpV2TelemetrySignalsLive = HttpApiBuilder.group(MapleApiV2, "telemetrySignals", (handlers) =>
	Effect.gen(function* () {
		const signals = yield* SignalPresenceService

		return handlers.handle("retrieve", () =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const presence = yield* signals.read(tenant)
				return toV2(presence)
			}),
		)
	}),
)
