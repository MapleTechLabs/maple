// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The ingest rule editor on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import type {
	V2IngestRule,
	V2IngestRulePreview,
	V2IngestRulePreviewParams,
	V2IngestRuleStats,
} from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { IngestRuleNewSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	ReadIngestRule,
	ReadIngestRuleEstimate,
	ReadIngestRuleImpact,
	ReadIngestRuleKeys,
	ReadIngestRuleSamples,
	ReadIngestRuleServices,
} from "../../../queries/settings-ingest-rule"
import { RetryEstimate, RetryImpact, RetryPreview, SaveIngestRule } from "./commands"
import type { Draft } from "./form"
import type { ImpactWindow } from "./impact"
import { seededIngestRule } from "./IngestRulePage"
import { currentDraft, INGEST_RULE_ENTRY, type IngestRuleModel, type IngestRuleProps } from "./model"
import type { PreviewSignal, Samples } from "./preview"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

export type IngestRuleAnswers = Readonly<{
	/** The URL's rule id; absent opens `/rules/new` with `search`. */
	ruleId?: string | undefined
	search?: typeof IngestRuleNewSearch.Type | undefined
	/** Absent: the session has not answered; `null`: it could not be read. */
	grants?: ReadonlyArray<Policy.Permission> | null | undefined
	rule?: Answer<V2IngestRule>
	keys?: ReadonlyArray<string> | undefined
	services?: ReadonlyArray<string> | undefined
	samples?: ((signal: PreviewSignal, service: string) => Answer<Samples>) | undefined
	impact?: ((window: ImpactWindow) => Answer<V2IngestRuleStats>) | undefined
	estimate?: ((payload: V2IngestRulePreviewParams) => Answer<V2IngestRulePreview>) | undefined
	/** What the viewer did, as the Model it leaves; `draft` is the draft the page starts from. */
	seed?: ((draft: Draft) => Partial<IngestRuleModel>) | undefined
}>

const read = <A>(answer: Answer<A>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: IngestRuleAnswers) =>
	Layer.mergeAll(
		ReadIngestRule.toLayer(() => read(answers.rule)),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		ReadIngestRuleKeys.toLayer(() =>
			answers.keys === undefined ? Effect.never : Effect.succeed(answers.keys),
		),
		ReadIngestRuleServices.toLayer(() =>
			answers.services === undefined ? Effect.never : Effect.succeed(answers.services),
		),
		ReadIngestRuleSamples.toLayer(({ signal, service }) => read(answers.samples?.(signal, service))),
		ReadIngestRuleImpact.toLayer(({ window }) => read(answers.impact?.(window))),
		ReadIngestRuleEstimate.toLayer(({ payload }) => read(answers.estimate?.(payload))),
		SaveIngestRule.toLayer(() => Effect.never),
		RetryPreview.toLayer(() => Effect.void),
		RetryImpact.toLayer(() => Effect.void),
		RetryEstimate.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const ingestRuleFixtureLayer = (answers: IngestRuleAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport. */
export const ingestRuleFixtureProps = (orgId: string, answers: IngestRuleAnswers): IngestRuleProps => ({
	ruleId: answers.ruleId ?? null,
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** The Model the answers' edits leave. */
export const ingestRuleSeed = (answers: IngestRuleAnswers): Partial<IngestRuleModel> => {
	if (answers.seed === undefined) return {}
	const rule = answers.rule
	const start = currentDraft({
		model: INGEST_RULE_ENTRY,
		props: ingestRuleFixtureProps("org_seed", answers),
		queries: {
			rule: rule !== undefined && "ok" in rule ? AsyncResult.success(rule.ok) : AsyncResult.initial(),
		},
	})
	return answers.seed(start)
}

/** The page on fixtures, over the answers' seed. */
export const ingestRuleFixturePage = (answers: IngestRuleAnswers) => seededIngestRule(ingestRuleSeed(answers))

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const ingestRuleIslandFixturePage = (answers: IngestRuleAnswers) =>
	ingestRuleFixturePage(answers).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
