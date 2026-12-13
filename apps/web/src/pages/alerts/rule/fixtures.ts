// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule page on fixture data, for its tests and lab entries: no API, no writes. */
import { AlertRuleId } from "@maple/domain/http"
import { Component } from "effect/ui"
import { formatWarehouseDateTime } from "@maple/query-client"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Effect, Layer, Schema, Stream } from "effect"
import { NOW, ruleId } from "../../../kit/alert-test-rows"
import { appRequestsLayer, Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ListRecentDeliveries, ListRuleChecks, ResolveRuleWindow } from "../../../queries/alert-rule"
import { ListActiveSilences, RulePreview } from "../../../queries/alerts-core"
import { AlertDestinationRows } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import { SaveSilence } from "../silence-dialog/messages"
import { bucketSpan } from "./actions"
import {
	FetchBucketChecks,
	LoadMoreChecks,
	OpenRuleInvestigation,
	RefreshRule,
	ToggleRuleEnabled,
} from "./messages"
import { ENTRY_MODEL, type RuleModel } from "./model"
import { seededRulePage } from "./RulePage"
import type { Answer, RuleAnswers } from "./states"
import { timelineRangeOf } from "./state"

const read = <A>(answer: Answer<A>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(toLoadFailure(new globalThis.Error(answer.failed)))

const rows = <A>(value: ReadonlyArray<A> | undefined) =>
	value === undefined ? Stream.never : Stream.make({ _tag: "Rows" as const, rows: value })

/** The window the answers' search names: its custom range, else the 24 hours up to `NOW`. */
export const fixtureWindow = (answers: RuleAnswers) =>
	answers.search?.startTime !== undefined && answers.search.endTime !== undefined
		? { startTime: answers.search.startTime, endTime: answers.search.endTime }
		: {
				startTime: formatWarehouseDateTime(Num.subtract(NOW, Num.multiply(24, 3_600_000))),
				endTime: formatWarehouseDateTime(NOW),
			}

export const fixtureRuleId = (answers: RuleAnswers) =>
	Schema.decodeSync(AlertRuleId)(answers.ruleId ?? ruleId(answers.ruleN ?? 2))

/** Every read answered as `answers` says; writes never answer. */
export const ruleFixtureData = (answers: RuleAnswers) =>
	Layer.mergeAll(
		ResolveRuleWindow.toLayer(() => Effect.succeed({ window: fixtureWindow(answers), nowMs: NOW })),
		AlertRuleRows.toLayer(() => rows(answers.rules)),
		AlertIncidentRows.toLayer(() => rows(answers.incidents)),
		AlertRuleStateRows.toLayer(() =>
			answers.states === undefined ? Stream.never : Stream.make(answers.states),
		),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		LoadChartRuntime.toLayer(() => (answers.isChartReady === true ? Effect.succeed({}) : Effect.never)),
		ReadThemeColors.toLayer(() => (answers.isChartReady === true ? Stream.make({}) : Stream.never)),
		ListActiveSilences.toLayer(() => read(answers.silences)),
		ListRecentDeliveries.toLayer(() => read(answers.deliveries)),
		ListRuleChecks.toLayer(() => read(answers.checks)),
		RulePreview.toLayer(() =>
			answers.preview === undefined
				? Effect.never
				: "ok" in answers.preview
					? Effect.succeed(answers.preview.ok)
					: Effect.fail({
							message: toLoadFailure(new globalThis.Error(answers.preview.failed)).message,
						}),
		),
		RefreshRule.toLayer(() => Effect.void),
		FetchBucketChecks.toLayer(() => Effect.never),
		LoadMoreChecks.toLayer(() => Effect.never),
		ToggleRuleEnabled.toLayer(() => Effect.never),
		OpenRuleInvestigation.toLayer(() => Effect.never),
		SaveSilence.toLayer(() => Effect.never),
		ListAlertFlows.toLayer(() => read(answers.flows)),
		RefreshAlertFlows.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const ruleFixtureLayer = (answers: RuleAnswers) =>
	Layer.mergeAll(
		ruleFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		ReconnectOrgCollections.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at UTC on a desktop viewport; the session is read when `answers` holds grants. */
export const ruleFixtureProps = (orgId: string, answers: RuleAnswers) => ({
	ruleId: fixtureRuleId(answers),
	search: answers.search ?? {},
	context: fixtureNativeContext({
		orgId,
		timeZone: "UTC",
		requiresSession: true,
		hasAlertFlows: answers.hasAlertFlows ?? false,
	}),
	media: DESKTOP_MEDIA,
})

/** The Model the answers imply: the clock read at `NOW`, and what the viewer did. */
export const ruleSeed = (answers: RuleAnswers, nowMs = NOW): RuleModel => {
	const ui = answers.ui ?? {}
	const base: RuleModel = {
		...ENTRY_MODEL,
		nowMs,
		stateFilter: ui.stateFilter ?? "all",
		checkStatusFilter: ui.checkStatusFilter ?? "all",
		signalSource: ui.signalSource ?? "preview",
		isDiagnosisExpanded: ui.isDiagnosisOpen ?? null,
		isShowingAllStages: ui.isShowingAllStages ?? false,
	}
	const bucket = ui.bucket
	const withBucket: RuleModel =
		bucket === undefined
			? base
			: {
					...base,
					selectedBucket: bucketSpan(bucket.index, timelineRangeOf(fixtureWindow(answers))),
					bucketChecks: bucket.checks,
					bucketRequest: 1,
				}
	const hasRule = answers.rules !== undefined && answers.rules.length > 0
	return answers.open === "silence" && hasRule
		? { ...withBucket, silenceOpen: true, silenceOpening: 1 }
		: withBucket
}

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const ruleIslandFixturePage = (answers: RuleAnswers) =>
	seededRulePage(ruleSeed(answers)).pipe(Component.provide([ruleFixtureData(answers), ...appRequestsLayer]))
