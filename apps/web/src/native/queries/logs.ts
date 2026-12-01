// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One log by its key, for `/logs/$logId`, through the app's `ReadCache`. */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { getLog } from "@maple/web-data/warehouse/logs"
import { Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** Every read of one log; the page's Try again invalidates it. */
export const LogTag = Query.Tag("log")

const LogKeyArgs = {
	orgId: Schema.String,
	timestamp: Schema.String,
	serviceName: Schema.String,
	traceId: Schema.optionalKey(Schema.String),
	spanId: Schema.optionalKey(Schema.String),
}
type LogKeyArgs = Schema.Struct.Type<typeof LogKeyArgs>

const inputOf = ({ orgId: _, ...key }: LogKeyArgs) => ({ data: key })

/** The log as a `ReadCache` read, keyed as the Foldkit page keyed it. */
export const logRead = cachedRead({
	operation: "getLog",
	idleTtlMs: IdleTtl.logsCount,
	schema: Schema.NullOr(LogRecord),
	orgId: (args: LogKeyArgs) => args.orgId,
	input: inputOf,
	load: (args: LogKeyArgs) => warehouseRead(Effect.map(getLog(inputOf(args)), (response) => response.data)),
})

/** The log, or `null` once it aged out of retention. */
export class GetLog extends Query.Service<GetLog>()("maple/GetLog", {
	args: LogKeyArgs,
	success: Schema.NullOr(LogRecord),
	error: LoadFailure,
	staleTime: "5 minutes",
	tags: [LogTag],
}) {
	static readonly layer = this.toLayer(logRead.fetcher)
}
