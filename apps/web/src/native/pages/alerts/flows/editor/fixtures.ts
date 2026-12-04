// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alert flow editor on fixture data, for its tests and lab entries: no API, no writes. */
import {
	AlertFlowPublicId,
	type V2AlertFlow,
	type V2AlertFlowRun,
	type V2EscalationChain,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { AlertDestinationRow, AlertRuleRow } from "@maple/web-data/collections/alerts"
import { Effect, Layer, Schema, Stream } from "effect"
import type { StatusPageTarget } from "../../../../model/alerts/flows/data"
import {
	BACKTEST,
	BROKEN_GRAPH,
	CHAINS,
	DESTINATIONS,
	FLOW,
	RULES,
	RUN,
	STATUS_PAGES,
} from "../../../../model/alerts/flows/test-fixtures"
import { appRequestsLayer, CloseRailSheet, LeavePage, Navigate, ShowToast } from "../../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../../context"
import { Outbox } from "../../../../outbox"
import { AlertDestinationRows } from "../../../../queries/alerts"
import { ListAlertFlowRuns, ListStatusPageTargets, RetrieveAlertFlow } from "../../../../queries/alert-flows"
import { AlertRuleRows } from "../../../../queries/overview"
import { ListEscalationChains } from "../../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../../queries/session-grants"
import type { FlowEditorProps } from "./def"
import { FlowEditorPageNoDeps } from "./FlowEditorPage"
import {
	BacktestFlowGraph,
	FlowEditorMessage as Msg,
	RefreshFlowChains,
	RefreshFlowReads,
	RefreshFlowStatusPages,
	SaveFlow,
	ValidateFlowGraph,
} from "./messages"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

/** What each read answers; an absent answer stays loading. */
export type FlowAnswers = Readonly<{
	/** The URL's raw flow id; absent is a new flow. */
	flowId?: string | undefined
	search?: Readonly<{ template?: string | undefined; fromRule?: string | undefined }> | undefined
	existing?: Answer<V2AlertFlow>
	runs?: Answer<ReadonlyArray<V2AlertFlowRun>>
	rules?: ReadonlyArray<AlertRuleRow> | undefined
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	chains?: Answer<ReadonlyArray<V2EscalationChain>>
	statusPages?: Answer<ReadonlyArray<StatusPageTarget>>
	grants?: ReadonlyArray<Policy.Permission> | undefined
}>

const read = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: FlowAnswers) =>
	Layer.mergeAll(
		RetrieveAlertFlow.toLayer(() => read(answers.existing)),
		ListAlertFlowRuns.toLayer(() => read(answers.runs)),
		AlertRuleRows.toLayer(() =>
			answers.rules === undefined
				? Stream.never
				: Stream.make({ _tag: "Rows" as const, rows: answers.rules }),
		),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		ListEscalationChains.toLayer(() => read(answers.chains)),
		ListStatusPageTargets.toLayer(() => read(answers.statusPages)),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		// The local checks stand in for the API's; the backtest answers with the fixture replay.
		ValidateFlowGraph.toLayer(() => Effect.never),
		BacktestFlowGraph.toLayer(({ seq }) =>
			Effect.succeed(Msg.CompletedBacktest({ seq, backtest: BACKTEST })),
		),
		SaveFlow.toLayer(() => Effect.never),
		RefreshFlowReads.toLayer(() => Effect.void),
		RefreshFlowChains.toLayer(() => Effect.void),
		RefreshFlowStatusPages.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const flowEditorFixtureLayer = (answers: FlowAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		LeavePage.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport, on a session. */
export const flowEditorFixtureProps = (orgId: string, answers: FlowAnswers): FlowEditorProps => ({
	flowId: answers.flowId ?? null,
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true, hasAlertFlows: true }),
	media: DESKTOP_MEDIA,
})

/** The flow's id as its URL spells it. */
export const FLOW_URL_ID = Schema.encodeSync(AlertFlowPublicId)(FLOW.id)

const LISTS: FlowAnswers = {
	rules: RULES,
	destinations: DESTINATIONS,
	chains: { ok: CHAINS },
	statusPages: { ok: STATUS_PAGES },
}

/** The lab's states: the mockup's flow, a new one, and the flow with two mistakes. */
export const flowEditorLabAnswers = (item: "editor" | "new" | "invalid"): FlowAnswers => {
	switch (item) {
		case "new":
			return LISTS
		case "editor":
			return { ...LISTS, flowId: FLOW_URL_ID, existing: { ok: FLOW }, runs: { ok: [RUN] } }
		case "invalid":
			return {
				...LISTS,
				flowId: FLOW_URL_ID,
				existing: { ok: { ...FLOW, graph: BROKEN_GRAPH } },
				runs: { ok: [RUN] },
			}
	}
}

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const flowEditorIslandFixturePage = (item: "editor" | "new" | "invalid") =>
	FlowEditorPageNoDeps.pipe(
		Component.provide([fixtureData(flowEditorLabAnswers(item)), ...appRequestsLayer]),
	)
