// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sessions list's reads answered from its states' fixture, for the parity test, stories and the lab. */
import { Array as Arr, Effect } from "effect"
import { AsyncResult } from "effect/reactivity"
import { agentFixtureContext, type AgentAnswers } from "../fixtures"
import { toolsFixtureOf, toolsTotalsOf } from "../tools/states"
import { initialListModel } from "./ListPage"
import type { ListReads } from "./ListView"
import {
	detailsOf,
	detectAnswer,
	failure,
	FULL_PAGE,
	LIST_DISTRIBUTIONS,
	LIST_EVALUATORS,
	LIST_FACETS,
	LIST_ROWS,
	type ListAnswers,
} from "./states"

const answer = <A>(isFailed: boolean, value: () => A) =>
	isFailed ? Effect.fail(failure) : Effect.sync(value)

const rowsOf = (answers: ListAnswers) =>
	answers.reads === "empty" ? [] : answers.reads === "full" ? FULL_PAGE : LIST_ROWS

/** The list's reads and presence for one state; reads absent stay loading. */
export const listAgentAnswers = (answers: ListAnswers): AgentAnswers => {
	const mode = answers.reads
	const presence =
		answers.presence === undefined ? {} : { presence: () => Effect.succeed(answers.presence ?? {}) }
	if (mode === undefined) return presence
	const rows = rowsOf(answers)
	return {
		...presence,
		// Later pages stay out: a server render shows the first.
		sessions: (_, offset) =>
			offset === undefined
				? answer(mode === "failed", () => ({ data: rows, ranked: rows.length }))
				: Effect.never,
		details: ({ pages }) => {
			const ids = new Set(Arr.flatMap(pages, (page) => Arr.map(page, (row) => row.sessionId)))
			return Effect.succeed(
				Arr.map(
					Arr.filter(rows, (row) => ids.has(row.sessionId)),
					detailsOf,
				),
			)
		},
		facets: () => answer(mode === "failed" || mode === "facets-failed", () => LIST_FACETS),
		distributions: () => Effect.succeed(LIST_DISTRIBUTIONS),
		evaluators: () => Effect.succeed(LIST_EVALUATORS),
		toolTotals: ({ selection }) => Effect.sync(() => toolsTotalsOf(selection)),
		toolBreakdowns: ({ selection }) => Effect.sync(() => ({ tools: toolsFixtureOf(selection).tools })),
		detect: detectAnswer,
	}
}

/** A state's props: the fixture org at UTC, in or outside the `llmEvals` rollout. */
export const listFixtureProps = (answers: ListAnswers, orgId: string) => {
	const base = agentFixtureContext(orgId)
	return {
		search: answers.search ?? {},
		...base,
		context: { ...base.context, hasLlmEvals: answers.isOutsideEvals !== true },
	}
}

/** A state's Model: painted when the state's details were asked for. */
export const listFixtureModel = (answers: ListAnswers) => ({
	...initialListModel(answers.search ?? {}),
	hasPaintedTable: answers.isPainted === true,
})

/** Reads a server render cannot reach: the next page in flight. */
export const listFixtureQueries = (answers: ListAnswers): Partial<ListReads> =>
	answers.isLoadingMore === true
		? {
				list: AsyncResult.success({
					items: FULL_PAGE,
					pages: [{ data: FULL_PAGE, ranked: FULL_PAGE.length }],
					more: { _tag: "Loading" },
				}),
			}
		: {}
