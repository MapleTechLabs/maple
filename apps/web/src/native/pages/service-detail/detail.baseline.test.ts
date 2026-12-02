// Baselines: the Foldkit /services/$serviceName page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Record as Rec, Result, Schema } from "effect"
import { AsyncData } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message as DeployPeekMessage } from "../../../page/services/detail/deploy-peek/message"
import { Message as PeekMessage } from "../../../page/services/detail/endpoint-peek/message"
import { Message } from "../../../page/services/detail/message"
import type { Model } from "../../../page/services/detail/model"
import { init, update } from "../../../page/services/detail/update"
import { view } from "../../../page/services/detail/view"
import { type Answer, DETAIL_STATES, type DetailAnswers, type DetailState } from "./detail-fixture-states"

const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

const contextOf = (state: DetailState): PageContext => ({
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
	...(state.hasProfiling === true && { hasProfiling: true }),
	...(state.audience !== undefined && { audience: state.audience }),
})

const html = (model: Model, context: PageContext) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

type Slot = Readonly<{ key: string | null; data: AsyncData.AsyncData<unknown, unknown> }>

const isPending = (slot: Slot | undefined) =>
	slot !== undefined && (AsyncData.isLoading(slot.data) || AsyncData.isRefreshing(slot.data))

const resultOf = <A>(answer: A | "failed") =>
	answer === "failed" ? Result.fail(FAILURE) : Result.succeed(answer)

/** The answer to a pending slot, when the state gives one. */
const answer = <A>(
	slot: Slot | undefined,
	value: Answer<A>,
	toMessage: (key: string, result: Result.Result<A, typeof FAILURE>) => Message,
): ReadonlyArray<Message> =>
	isPending(slot) && value !== undefined ? [toMessage(slot?.key ?? "", resultOf<A>(value))] : []

const answers = (model: Model, given: DetailAnswers): ReadonlyArray<Message> => [
	...answer(model.overview, given.overview, (key, result) =>
		Message.CompletedFetchOverview({ key, result }),
	),
	...answer(model.operations, given.operations, (key, result) =>
		Message.CompletedFetchOperations({ key, result }),
	),
	...answer(model.issues, given.issues, (key, result) => Message.CompletedFetchIssues({ key, result })),
	...answer(model.deploys, given.deploys, (key, result) => Message.CompletedFetchDeploys({ key, result })),
	...answer(model.usage, given.usage, (key, result) => Message.CompletedFetchUsage({ key, result })),
	...(isPending(model.uptimeMonitors) && given.uptime !== undefined
		? [
				Message.CompletedFetchUptimeMonitors({
					key: model.uptimeMonitors.key ?? "",
					result:
						given.uptime === "failed"
							? Result.fail(FAILURE)
							: Result.succeed(given.uptime.monitors),
					grants: given.uptime === "failed" ? [] : given.uptime.grants,
				}),
			]
		: []),
	...answer(model.sourceMaps, given.sourceMaps, (key, result) =>
		Message.CompletedFetchSourceMaps({ key, result }),
	),
	...answer(model.workloads, given.workloads, (key, result) =>
		Message.CompletedFetchWorkloads({ key, result }),
	),
	...answer(model.runtimes, given.runtimes, (key, result) =>
		Message.CompletedFetchRuntimes({ key, result }),
	),
	...answer(model.dependencies, given.dependencies, (key, result) =>
		Message.CompletedFetchDependencies({ key, result }),
	),
	...answer(model.endpoints, given.endpoints, (key, result) =>
		Message.CompletedFetchEndpoints({ key, result }),
	),
	...answer(model.apiOverview, given.apiOverview, (key, result) =>
		Message.CompletedFetchApiOverview({ key, result }),
	),
	...answer(model.endpointSeries, given.endpointSeries, (key, result) =>
		Message.CompletedFetchEndpointSeries({ key, result }),
	),
	...answer(model.statusBreakdown, given.statusBreakdown, (key, result) =>
		Message.CompletedFetchStatusBreakdown({ key, result }),
	),
	...answer(model.profile, given.profile, (key, result) => Message.CompletedFetchProfile({ key, result })),
	...answer(model.deployPeek.before, given.deployBefore, (key, result) =>
		Message.GotDeployPeekMessage({
			message: DeployPeekMessage.CompletedFetchOperations({ side: "before", key, result }),
		}),
	),
	...answer(model.deployPeek.after, given.deployAfter, (key, result) =>
		Message.GotDeployPeekMessage({
			message: DeployPeekMessage.CompletedFetchOperations({ side: "after", key, result }),
		}),
	),
	...answer(model.deployPeek.shipped, given.shipped, (key, result) =>
		Message.GotDeployPeekMessage({ message: DeployPeekMessage.CompletedFetchShipped({ key, result }) }),
	),
	...Arr.flatMap(Rec.toEntries(model.endpointPeek.details), ([spanName, slot]) =>
		answer(slot, given.endpointDetails?.get(spanName), (key, result) =>
			Message.GotEndpointPeekMessage({
				message: PeekMessage.CompletedFetchDetail({ spanName, key, result }),
			}),
		),
	),
	...Arr.flatMap(Rec.toEntries(model.commits), ([sha, data]) => {
		const commit = given.commits?.get(sha)
		return AsyncData.isLoading(data) && commit !== undefined
			? [
					Message.CompletedFetchCommit({
						sha,
						result:
							"failedWith" in commit
								? Result.fail({ tag: commit.failedWith })
								: Result.succeed(commit),
					}),
				]
			: []
	}),
]

const step = (context: PageContext) => (model: Model, message: Message) =>
	update(model, message, context).model

/** Answers pending reads until none is left (an answer can start the next read). */
const settle = (model: Model, given: DetailAnswers, context: PageContext, depth = 0): Model => {
	const pending = answers(model, given)
	return pending.length === 0 || depth > 8
		? model
		: settle(Arr.reduce(pending, model, step(context)), given, context, depth + 1)
}

export const baselineModel = (state: DetailState): Model => {
	const context = contextOf(state)
	const started = init({ serviceName: state.serviceName, search: state.search }, context).model
	const clocked = step(context)(
		started,
		Message.CompletedResolveClock({ nowMs: state.nowMs, mode: "Load" }),
	)
	const ready = Arr.reduce(
		[Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		clocked,
		step(context),
	)
	return settle(ready, state.answers, context)
}

describe("service detail baselines", () => {
	it.each(Arr.map(DETAIL_STATES, (state) => [state.name, state] as const))("%s", async (name, state) => {
		await expect(await html(baselineModel(state), contextOf(state))).toMatchFileSnapshot(
			`./__parity__/detail-${name}.html`,
		)
	})
})
