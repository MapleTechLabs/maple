import { Array as Arr, Effect, String as Str } from "effect"
import type { TenantContext } from "@maple/domain/http"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import {
	QueryEngineExecuteResponse,
	type PromqlLabelValuesQuery,
	type QueryEngineExecuteRequest,
} from "@maple/domain/query-engine"
import { validateTimeRange } from "@maple/query-engine/runtime"
import type { PromqlQueryService } from "../promql/PromqlQueryService"

/** PromQL label discovery shares the range ceiling and result shape of attribute discovery. */
export const executePromqlLabelValues = (
	labelValues: (typeof PromqlQueryService.Service)["labelValues"],
	tenant: TenantContext,
	request: Pick<QueryEngineExecuteRequest, "startTime" | "endTime">,
	query: PromqlLabelValuesQuery,
) =>
	validateTimeRange(request).pipe(
		Effect.flatMap(({ startMs, endMs }) =>
			labelValues(tenant, {
				name: query.label,
				matches: query.match === undefined || Str.trim(query.match) === "" ? [] : [query.match],
				startMs,
				endMs,
			}),
		),
		Effect.map(
			({ data: values }) =>
				new QueryEngineExecuteResponse({
					result: {
						kind: "attributeValues",
						source: "metrics",
						data: Arr.map(values, (value) => ({ value, count: 0 })),
					},
				}),
		),
		Effect.catchTags({
			"@maple/backend/promql/PromqlBadQueryError": (error) =>
				Effect.fail(
					new QueryEngineValidationError({
						message: "Invalid PromQL label values query",
						details: [error.message],
					}),
				),
			"@maple/backend/promql/PromqlExecutionError": (error) =>
				Effect.fail(
					new QueryEngineValidationError({
						message: "PromQL label values query could not run",
						details: [error.message],
					}),
				),
		}),
	)
