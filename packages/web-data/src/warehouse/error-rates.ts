import { Clock, Effect, Schema, Array as Arr } from "effect"
import { ErrorRateByServiceRequest } from "@maple/domain/http"
import { MapleInternalHttp } from "./warehouse-services"
import { WarehouseDateTimeString, decodeInput, runWarehouseQuery } from "./effect-utils"
import { default24hTimeRange as defaultTimeRange } from "./timeseries-utils"

const GetErrorRateByServiceInput = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
})

export type GetErrorRateByServiceInput = typeof GetErrorRateByServiceInput.Type

export const getErrorRateByService = Effect.fn("QueryEngine.getErrorRateByService")(function* ({
	data,
}: {
	data: GetErrorRateByServiceInput
}) {
	const input = yield* decodeInput(GetErrorRateByServiceInput, data ?? {}, "getErrorRateByService")

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const result = yield* runWarehouseQuery("errorRateByService", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.errorRateByService({
				payload: new ErrorRateByServiceRequest({
					startTime: input.startTime ?? fallback.startTime,
					endTime: input.endTime ?? fallback.endTime,
				}),
			})
		}),
	)

	return {
		data: Arr.map(result.data, (row) => ({
			serviceName: row.serviceName,
			totalLogs: row.totalLogs,
			errorLogs: row.errorLogs,
			errorRate: row.errorRate,
		})),
	}
})
