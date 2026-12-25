import { Schema, Array as Arr, Option } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { from, param, array, string } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import type { DeploymentTrafficRequest } from "@maple/domain/http"
import { CHNumber, CHNumberOrZero } from "../schema"
import { orgIdParam } from "../tables"
import { PLACEHOLDER_COMMIT_SHAS } from "./releases"

export const deploymentTrafficRowSchema = Schema.Struct({
	service: Schema.String,
	spans: CHNumber,
	errors: CHNumber,
	errorTypes: Schema.Array(Schema.String),
	p95Ms: CHNumberOrZero,
	versioned: CHNumber,
	matched: CHNumber,
	lastRevision: Schema.String,
})

/** Raw spans retain the region. All health numbers include unversioned traffic, and the share
 * denominator is only the spans with a real revision. Both windows are half-open. */
export const deploymentTrafficQuery = (
	input: Pick<DeploymentTrafficRequest, "targets" | "environment" | "region">,
) =>
	from(Datasources.traces)
		.select(($) => {
			const sha = $.ResourceAttributes.get("vcs.ref.head.revision")
			const known = CH.notInList(sha, PLACEHOLDER_COMMIT_SHAS)
			return {
				service: $.ServiceName,
				spans: CH.count(),
				errors: CH.countIf($.StatusCode.eq("Error")),
				// The 21st distinct type signals truncation. Never call a type new against a truncated baseline.
				errorTypes: CH.rawExpr(
					"groupUniqArrayIf(21)(SpanAttributes['error.type'], StatusCode = 'Error' AND SpanAttributes['error.type'] != '')",
					array(string),
				),
				p95Ms: CH.quantile(0.95)($.Duration).div(1_000_000),
				versioned: CH.countIf(known),
				matched: CH.countIf(
					known.and(
						CH.or(
							...Arr.map(input.targets, (target) =>
								$.ServiceName.eq(target.service).and(sha.eq(target.release)),
							),
						),
					),
				),
				lastRevision: CH.argMax(sha, CH.if_(known, CH.toUnixTimestamp64Nano($.Timestamp), CH.lit(0))),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lt(param.dateTime("endTime")),
			CH.inList(
				$.ServiceName,
				Arr.map(input.targets, (t) => t.service),
			),
			deploymentEnvExpr($.ResourceAttributes).eq(input.environment),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(input.region), (region) =>
					$.ResourceAttributes.get("maple.region").eq(region),
				),
			),
		])
		.groupBy("service")
		.format("JSON")
