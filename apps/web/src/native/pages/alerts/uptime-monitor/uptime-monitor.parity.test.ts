// Baselines: the Foldkit uptime monitor page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { NOW, ORG } from "../../../../page/kit/alert-test-rows"
import { Message } from "../../../../page/alerts/uptime-monitor/message"
import type { Model } from "../../../../page/alerts/uptime-monitor/model"
import { init, update } from "../../../../page/alerts/uptime-monitor/update"
import { view } from "../../../../page/alerts/uptime-monitor/view"
import { rawMonitorIdOf, statsOf, type UptimeAnswers, type UptimeEdit, UPTIME_STATES } from "./states"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const result = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Step = (model: Model) => ReadonlyArray<Message>

const editMessage = (edit: UptimeEdit): Message =>
	edit === "toggle"
		? Message.ClickedToggle()
		: edit === "check"
			? Message.ClickedCheckNow()
			: Message.HoveredCheck({ index: 1 })

const stepsOf = (answers: UptimeAnswers): ReadonlyArray<Step> => {
	const { grants, monitor, stats, destinations, incidents } = answers
	const window = answers.window ?? "24h"
	return [
		() => [Message.ReadClock({ nowMs: NOW })],
		() => (grants === undefined ? [] : [Message.CompletedFetchSession({ orgId: ORG, grants })]),
		// The window is picked before the monitor lands, so its checks are read once.
		() => (window === "24h" ? [] : [Message.PickedWindow({ window })]),
		(model) =>
			monitor === undefined
				? []
				: [Message.CompletedFetchMonitor({ key: model.monitor.key ?? "", result: result(monitor) })],
		() =>
			destinations === undefined
				? []
				: [Message.UpdatedDestinations({ orgId: ORG, rows: destinations })],
		() => (incidents === undefined ? [] : [Message.UpdatedIncidents({ orgId: ORG, rows: incidents })]),
		(model) =>
			stats === undefined || model.stats.key === null
				? []
				: [
						Message.CompletedFetchStats({
							key: model.stats.key ?? "",
							result:
								typeof stats !== "string" && "failed" in stats
									? Result.fail(stats.failed)
									: Result.succeed({ ...statsOf(stats, window), window }),
						}),
					],
		() =>
			answers.checksFilter === undefined
				? []
				: [Message.PickedChecksFilter({ filter: answers.checksFilter })],
		() => Arr.map(answers.edits ?? [], editMessage),
	]
}

/** The charts as the answers have them. */
const settled = (model: Model, answers: UptimeAnswers): Model => ({
	...model,
	chartRuntime:
		answers.charts === "ready"
			? ChartRuntime.Ready()
			: answers.charts === "failed"
				? ChartRuntime.Failed({ reason: "offline" })
				: model.chartRuntime,
	themeColors: answers.charts === "ready" ? {} : model.themeColors,
})

const modelOf = (answers: UptimeAnswers): Model =>
	settled(
		Arr.reduce(
			stepsOf(answers),
			init({ _tag: "AlertsUptimeMonitor", monitorId: rawMonitorIdOf(answers), search: {} }, context)
				.model,
			(model, step) =>
				Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
		),
		answers,
	)

describe("uptime monitor page baselines", () => {
	it.each(UPTIME_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
