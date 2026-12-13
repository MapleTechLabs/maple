export * as Maple from "./layer.js"
export type { MapleConfig, MapleProfilingConfig } from "./layer.js"
export type { ProfilingOptions } from "./profiling.js"
export * as MapleFlush from "./flushable.js"
export type { FlushableTelemetry, MapleFlushableConfig } from "./flushable.js"
export type { FinishedSpan, MapleSpanOptions } from "../shared/span-options.js"
export type { MapleSamplingOptions } from "../shared/head-sampler.js"
export type { ExportDrop } from "../shared/otlp-layer.js"
export { derivePlatformAttributes, getAutoPlatformAttributes, type PlatformInputs } from "./platform.js"
export * as MapleEvents from "./events.js"
export type {
	GroupIdentifyOptions,
	IdentifyOptions,
	MapleEventsApi,
	MapleEventsConfig,
	MapleEventsHandle,
	TrackOptions,
} from "./events.js"
