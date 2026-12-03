// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation page on fixture data, for its tests and lab entries: no API, no writes. */
import type { V2Investigation } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { Command, Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option, Stream } from "effect"
import type { InvestigationSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	AbortChatTurn,
	DecideChatApproval,
	LoadChatHistory,
	PostChatMessage,
} from "../conversation/chat-commands"
import { ChatMessage } from "../conversation/chat-model"
import type { UIMessage } from "../conversation/ui-message"
import { InvestigationDef, type InvestigationProps, investigationPageImpl } from "./InvestigationPage"
import { InvestigationMessage, ResolveInvestigation, RestartInvestigation, RetryEscalation } from "./messages"
import {
	type Escalation,
	HandoffRepo,
	InvestigationEscalation,
	InvestigationSync,
	KnownServices,
	type LogBucket,
	SignalLogs,
	SignalTraces,
	type Sync,
} from "./queries"
import { ENTRY_MODEL, followConversation, type InvestigationModel, replaceCanvas } from "./state"
import type { OverviewRow } from "./derive"

/** A read that answered, failed, or has not answered yet (`undefined`). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: string }> | undefined

export type InvestigationAnswers = Readonly<{
	/** The route's id; the synced investigation's own by default. */
	id?: string | undefined
	search?: typeof InvestigationSearch.Type | undefined
	/** `undefined` while the live row has not arrived. */
	sync?: Sync | undefined
	/** The session's grants; with none the page runs without a session (every permission). */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	aiCardGate?: "trial" | "no_plan" | undefined
	logs?: Answer<ReadonlyArray<LogBucket>> | undefined
	traces?: Answer<ReadonlyArray<OverviewRow>> | undefined
	escalation?: Answer<Escalation | null> | undefined
	repo?: string | null | undefined
	busy?: "resolve" | "restart" | undefined
	nowMs?: number | undefined
	/** The chat's stored thread; the history read never answers without it. */
	history?: ReadonlyArray<UIMessage> | undefined
}>

const read = <A>(answer: Answer<A>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(toLoadFailure(new globalThis.Error(answer.failed)))

const readyOf = (answers: InvestigationAnswers): Option.Option<V2Investigation> =>
	answers.sync?._tag === "Ready" ? Option.some(answers.sync.investigation) : Option.none()

/** The page's reads answered from `answers`; its writes never answer. */
export const investigationFixtureData = (answers: InvestigationAnswers) =>
	Layer.mergeAll(
		InvestigationSync.toLayer(() =>
			answers.sync === undefined ? Stream.never : Stream.make(answers.sync),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		SignalLogs.toLayer(() => read(answers.logs)),
		SignalTraces.toLayer(() => read(answers.traces)),
		InvestigationEscalation.toLayer(() => read(answers.escalation)),
		HandoffRepo.toLayer(() => (answers.repo === undefined ? Effect.never : Effect.succeed(answers.repo))),
		KnownServices.toLayer(() => Effect.succeed([])),
		LoadChartRuntime.toLayer(() => Effect.never),
		ReadThemeColors.toLayer(() => Stream.never),
		ResolveInvestigation.toLayer(() => Effect.never),
		RestartInvestigation.toLayer(() => Effect.never),
		RetryEscalation.toLayer(() => Effect.void),
		LoadChatHistory.toLayer(({ generation }) =>
			answers.history === undefined
				? Effect.never
				: Effect.succeed(
						ChatMessage.SucceededLoadHistory({
							generation,
							history: { messages: answers.history, cursor: 0, running: false },
						}),
					),
		),
		PostChatMessage.toLayer(() => Effect.never),
		AbortChatTurn.toLayer(() => Effect.void),
		DecideChatApproval.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const investigationFixtureLayer = (answers: InvestigationAnswers) =>
	Layer.mergeAll(
		investigationFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

export const FIXTURE_ORG = "org_parity"

/** The page's props at UTC on a desktop viewport; the session is read when `answers` holds grants. */
export const investigationFixtureProps = (answers: InvestigationAnswers): InvestigationProps => ({
	id:
		answers.id ??
		Option.getOrElse(
			Option.map(readyOf(answers), (found) => found.id),
			() => "inv_missing",
		),
	search: answers.search ?? {},
	context: {
		...fixtureNativeContext({
			orgId: FIXTURE_ORG,
			timeZone: "UTC",
			requiresSession: answers.grants !== undefined,
		}),
		aiCardGate: answers.aiCardGate ?? null,
	},
	media: DESKTOP_MEDIA,
})

/** The Model the answers imply: the clock read, the graph placed and the thread mounted as on sync. */
export const investigationSeed = (answers: InvestigationAnswers, nowMs: number): InvestigationModel => {
	const found = readyOf(answers)
	const chat = followConversation(null, FIXTURE_ORG, answers.search ?? {}, found)
	return {
		...ENTRY_MODEL,
		nowMs: answers.nowMs ?? nowMs,
		busy: answers.busy ?? null,
		canvas: Option.match(found, {
			onNone: () => ENTRY_MODEL.canvas,
			onSome: (investigation) => replaceCanvas(ENTRY_MODEL.canvas, investigation, "UTC"),
		}),
		chat: chat === null ? null : chat.model,
	}
}

/** The page entered over `seed`, its clock already read; a mounted thread reads its history. */
export const seededInvestigationPage = (seed: InvestigationModel) =>
	InvestigationDef.make({
		...investigationPageImpl,
		init: ($) =>
			seed.chat === null
				? $.set(seed)
				: $.set(seed).run(
						Command.map(
							LoadChatHistory.make({
								sessionId: seed.chat.sessionId,
								generation: seed.chat.generation,
							}),
							(message) => InvestigationMessage.GotChatMessage({ message }),
						),
					),
	})

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const investigationIslandFixturePage = (answers: InvestigationAnswers, nowMs: number) =>
	seededInvestigationPage(investigationSeed(answers, nowMs)).pipe(
		Component.provide([investigationFixtureData(answers), ...appRequestsLayer]),
	)
