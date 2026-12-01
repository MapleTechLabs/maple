import { OrgId } from "@maple/domain"
import { AlertFlowRunPublicId } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, test } from "vitest"
import type { PageContext } from "../../../contract"
import { ORG } from "../../../kit/alert-test-rows"
import { RUN } from "../shared/test-fixtures"
import { Message } from "./model"
import { init, update } from "./update"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const route = { _tag: "AlertFlowRun" as const, runId: Schema.encodeSync(AlertFlowRunPublicId)(RUN.id) }
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

describe("alert flow run page", () => {
	test("a flow that could not be read says so and reads again on Try again; a deleted one does not", () => {
		const loaded = update(
			init(route, context).model,
			Message.CompletedFetchRun({ result: Result.succeed(RUN) }),
			context,
		).model
		const failed = update(
			loaded,
			Message.CompletedFetchFlow({ result: Result.fail(toLoadFailure(new Error("network"))) }),
			context,
		)
		expect(failed.model.isFlowFailed).toBe(true)
		const retried = update(failed.model, Message.ClickedRetryFlow(), context)
		expect(names(retried.commands)).toEqual(["FetchAlertFlowOfRun"])
		expect(retried.model.isFlowFailed).toBe(false)
		const deleted = update(
			loaded,
			Message.CompletedFetchFlow({
				result: Result.fail({ ...toLoadFailure(new Error("gone")), code: "alert_flow_not_found" }),
			}),
			context,
		)
		expect(deleted.model.isFlowFailed).toBe(false)
	})
})
