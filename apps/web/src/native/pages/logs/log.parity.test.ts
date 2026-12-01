// Baselines: the Foldkit /logs/$logId page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { encodeLogKey } from "@maple/views/lib/log-key"
import * as LogDetail from "@maple/views/logs/log-sheet"
import {
	FIXTURE_ERROR_LOG,
	FIXTURE_TRACE_LOGS,
	FIXTURE_TRACE_SPANS,
	fixtureLogs,
} from "@maple/views/logs/fixtures"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message, type Model } from "../../../page/logs/log/model"
import { init, update } from "../../../page/logs/log/update"
import { view } from "../../../page/logs/log/view"

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const step = (model: Model, message: Message) => update(model, message, CONTEXT).model

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: { context: CONTEXT },
			toParentMessage: (m) => m,
		}),
	)

const entered = () => init({ _tag: "Log", logId: encodeLogKey(FIXTURE_ERROR_LOG) }, CONTEXT).model
const answeredWith = (result: Result.Result<LogRecord | null, LoadFailure>) => {
	const model = entered()
	return step(model, Message.CompletedFetchLog({ key: model.log.key ?? "", result }))
}

const withPanels = (): Model => {
	const shown = answeredWith(Result.succeed(FIXTURE_ERROR_LOG))
	const detail = shown.detail
	const answers: ReadonlyArray<LogDetail.Message> = [
		...(detail.traceLogs.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchTraceLogs({
						key: detail.traceLogs.key,
						result: Result.succeed(FIXTURE_TRACE_LOGS),
					}),
				]),
		...(detail.traceSpans.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchTraceSpans({
						key: detail.traceSpans.key,
						result: Result.succeed(FIXTURE_TRACE_SPANS),
					}),
				]),
		...(detail.contextBefore.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchContext({
						key: detail.contextBefore.key,
						side: "before",
						result: Result.succeed(fixtureLogs(3, false)),
					}),
				]),
		...(detail.contextAfter.key === null
			? []
			: [
					LogDetail.Message.CompletedFetchContext({
						key: detail.contextAfter.key,
						side: "after",
						result: Result.succeed([]),
					}),
				]),
	]
	return Arr.reduce(
		Arr.map(answers, (message) => Message.GotDetailMessage({ message })),
		shown,
		step,
	)
}

describe("log page baselines", () => {
	it("draws every state", async () => {
		const states: ReadonlyArray<readonly [string, Model]> = [
			["invalid-link", init({ _tag: "Log", logId: "garbage" }, CONTEXT).model],
			["loading", entered()],
			["failed", answeredWith(Result.fail(toLoadFailure(new Error("The warehouse is unreachable"))))],
			["not-found", answeredWith(Result.succeed(null))],
			["loaded", answeredWith(Result.succeed(FIXTURE_ERROR_LOG))],
			["loaded-panels", withPanels()],
		]
		await Promise.all(
			Arr.map(states, async ([name, model]) =>
				expect(await html(model)).toMatchFileSnapshot(`__parity__/log-${name}.html`),
			),
		)
	})
})
