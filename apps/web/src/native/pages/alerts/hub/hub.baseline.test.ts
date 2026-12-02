// Baselines: the Foldkit alerts hub's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Menu from "@maple/views/ui/menu"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/alerts/hub/message"
import type { Model } from "../../../../page/alerts/hub/model"
import {
	chainMenuId,
	init,
	monitorMenuId,
	routeChanged,
	scheduleMenuId,
	SILENCE_SHEET,
	update,
	windowMenuId,
} from "../../../../page/alerts/hub/update"
import { view } from "../../../../page/alerts/hub/view"
import { CHAIN_IN_USE_CODE } from "../../../../page/alerts/shared/escalation-chains"
import { hubAt, NOW, ORG } from "../../../../page/kit/alert-test-rows"
import { type Answer, HUB_STATES, type HubAnswers } from "./states"

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: NonNullable<Answer<A>>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(toLoadFailure(new Error(answer.failed)))

const answered =
	<A>(
		answer: Answer<A>,
		keyOf: (model: Model) => string | null | undefined,
		toMessage: (key: string, result: ReturnType<typeof resultOf<A>>) => Message,
	): Step =>
	(model) => {
		const key = keyOf(model)
		return answer === undefined || key === undefined || key === null
			? []
			: [toMessage(key, resultOf(answer))]
	}

const pick = (menuId: string, value: string) =>
	Message.GotRowMenuMessage({
		menuId,
		message: Menu.Message.ClickedItem({ index: 0, item: { kind: "Item", value } }),
	})

const first = <A>(answer: Answer<ReadonlyArray<A>>): A | undefined =>
	answer !== undefined && "ok" in answer ? answer.ok[0] : undefined

const openSteps = (answers: HubAnswers): ReadonlyArray<Message> => {
	const chain = first(answers.chains)
	const window = first(answers.windows)
	switch (answers.open) {
		case undefined:
		case "silence":
		case "edit-destination":
			return []
		case "new-destination":
			return [Message.ClickedNewDestination()]
		case "delete-destination": {
			const row = answers.destinations?.[0]
			return row === undefined ? [] : [pick(`destination:${row.id}`, "delete")]
		}
		case "delete-monitor": {
			const monitor = first(answers.monitors)
			return monitor === undefined ? [] : [pick(monitorMenuId(monitor.id), "delete")]
		}
		case "delete-chain":
			return chain === undefined ? [] : [pick(chainMenuId(chain.id), "delete")]
		case "delete-chain-in-use":
			return chain === undefined
				? []
				: [
						pick(chainMenuId(chain.id), "delete"),
						Message.ClickedConfirmDeleteChain(),
						Message.CompletedDeleteChain({
							chainId: chain.id,
							result: Result.fail({
								...toLoadFailure(new Error("in use")),
								code: CHAIN_IN_USE_CODE,
							}),
						}),
					]
		case "delete-schedule": {
			const schedule = first(answers.schedules)
			return schedule === undefined ? [] : [pick(scheduleMenuId(schedule.id), "delete")]
		}
		case "delete-window":
			return window === undefined ? [] : [pick(windowMenuId(window.id), "delete")]
		case "edit-window":
			return window === undefined ? [] : [pick(windowMenuId(window.id), "edit")]
		case "new-window":
			return [Message.ClickedNewWindow()]
	}
}

const stepsOf = (answers: HubAnswers): ReadonlyArray<Step> => [
	() => [
		Message.ReadClock({ nowMs: NOW }),
		...(answers.grants === undefined
			? []
			: [Message.CompletedFetchSession({ orgId: ORG, grants: answers.grants })]),
		...(answers.rules === undefined ? [] : [Message.UpdatedRules({ orgId: ORG, rows: answers.rules })]),
		...(answers.states === undefined
			? []
			: [Message.UpdatedRuleStates({ orgId: ORG, rows: answers.states })]),
		...(answers.incidents === undefined
			? []
			: [Message.UpdatedIncidents({ orgId: ORG, rows: answers.incidents })]),
		...(answers.destinations === undefined
			? []
			: [Message.UpdatedDestinations({ orgId: ORG, rows: answers.destinations })]),
		...(answers.isSyncFailed === true ? [Message.FailedLoadAlerts({ orgId: ORG })] : []),
		...(answers.members === undefined
			? []
			: [Message.CompletedFetchMembers({ result: Result.succeed(answers.members) })]),
	],
	answered(
		answers.deliveries,
		(m) => m.deliveries.key,
		(key, result) => Message.CompletedFetchDeliveries({ key, result }),
	),
	answered(
		answers.routingDeliveries,
		(m) => m.routingDeliveries.key,
		(key, result) => Message.CompletedFetchRoutingDeliveries({ key, result }),
	),
	answered(
		answers.namespaces,
		(m) => m.serviceNamespaces.key,
		(key, result) => Message.CompletedFetchServiceNamespaces({ key, result }),
	),
	answered(
		answers.monitors,
		(m) => m.monitors.key,
		(key, result) => Message.CompletedFetchMonitors({ key, result }),
	),
	answered(
		answers.slos,
		(m) => m.slos.key,
		(key, result) => Message.CompletedFetchSlos({ key, result }),
	),
	answered(
		answers.chains,
		(m) => m.chains.key,
		(key, result) => Message.CompletedFetchChains({ key, result }),
	),
	answered(
		answers.schedules,
		(m) => m.schedules.key,
		(key, result) => Message.CompletedFetchSchedules({ key, readAtMs: NOW, result }),
	),
	answered(
		answers.silences,
		(m) => m.silences.key,
		(key, result) => Message.CompletedFetchSilences({ key, result }),
	),
	answered(
		answers.windows,
		(m) => m.windows.key,
		(key, result) => Message.CompletedFetchWindows({ key, result }),
	),
	() => [
		...(answers.rulesQuery === undefined
			? []
			: [Message.ChangedRulesQuery({ value: answers.rulesQuery })]),
		...(answers.uptimeQuery === undefined
			? []
			: [Message.ChangedUptimeQuery({ value: answers.uptimeQuery })]),
		...(answers.uptimeStatus === undefined
			? []
			: [Message.ClickedUptimeStatus({ filter: answers.uptimeStatus })]),
	],
	() => openSteps(answers),
]

export const hubContext = (answers: HubAnswers): PageContext => ({
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
	...(answers.audience === undefined ? {} : { audience: answers.audience }),
})

const modelOf = (answers: HubAnswers): Model => {
	const context = hubContext(answers)
	const folded = Arr.reduce(stepsOf(answers), init(hubAt(answers.at), context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)
	// "New silence" pushes `?sheet=silence`; the route change it makes opens the panel.
	return answers.open === "silence"
		? routeChanged(folded, hubAt({ ...answers.at, sheet: SILENCE_SHEET }), context).model
		: folded
}

describe("alerts hub baselines", () => {
	it.each(HUB_STATES)("draws %s", async (name, answers) => {
		const context = hubContext(answers)
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
