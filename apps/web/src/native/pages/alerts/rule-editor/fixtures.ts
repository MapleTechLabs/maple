// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule editor on fixture data, for its tests and lab entries: no API, no writes. */
import type { AlertRulePreviewResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { encodeJson } from "@maple/views/data/request-key"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Option, Stream } from "effect"
import { resolveWindow } from "../../../../data/time-range"
import * as F from "./form-steps"
import { previewPayload } from "../../../model/alerts/shared/preview"
import { NOW } from "../../../model/kit/alert-test-rows"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { ListChatConnectors, RefreshChatConnectors } from "../../../kit/destination-dialog/data"
import { Outbox } from "../../../outbox"
import { RulePreview } from "../../../queries/alerts-core"
import { AlertDestinationRows } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import {
	ListEscalationChains,
	ListMetricOptions,
	ReadAutocompleteLookups,
	ReadMetricKeys,
	SourceDashboard,
} from "../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { flowRefOf } from "../../../model/alerts/flows/routed-by"
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import type { EditorInputs } from "./state"
import { DRAFT_ID, previewOf } from "./fixture-wire"
import { GenerateDraftId, RefreshEditorChains, RunRuleTest, SaveRule } from "./messages"
import { DEFAULT_PREVIEW_PRESET, ENTRY_MODEL, type RuleEditorModel } from "./model"
import { seededRuleEditorPage } from "./RuleEditorPage"
import { editForm, followRows, switchKind, touched, withMissingCardsOpen } from "./state"
import type { EditorAction, EditorAnswers, PreviewAnswer } from "./states"
import { expandCard, pressSave, startTest } from "./steps"

const UTC = "UTC"

/** The preview window the fixtures draw over: the default lookback at `NOW`. */
export const fixtureWindow = resolveWindow({ preset: DEFAULT_PREVIEW_PRESET, snap: true, timeZone: UTC }, NOW)
const windowMs = {
	min: toEpochMs(normalizeTimestampInput(fixtureWindow.startTime)),
	max: toEpochMs(normalizeTimestampInput(fixtureWindow.endTime)),
}

const responseOf = (answer: NonNullable<PreviewAnswer>): AlertRulePreviewResponse | null =>
	"ok" in answer ? (answer.ok === "series" ? previewOf(windowMs) : answer.ok) : null

const timingOf = (answer: PreviewAnswer) =>
	answer === undefined ? null : (responseOf(answer)?.queryTiming ?? null)

export const fixtureInputs = (answers: EditorAnswers): EditorInputs => ({
	search: answers.search ?? {},
	rules: answers.rules ?? null,
	isRulesLoadFailed: answers.isRulesLoadFailed === true,
	states: null,
	destinations: answers.destinations ?? null,
	dashboards:
		answers.dashboards === undefined || answers.dashboards === "failed" ? null : answers.dashboards,
	isDashboardsLoadFailed: answers.dashboards === "failed",
	routingFlows:
		answers.hasAlertFlows !== true
			? { _tag: "Loaded", flows: [] }
			: answers.flows === undefined
				? null
				: answers.flows === null
					? { _tag: "Failed" }
					: { _tag: "Loaded", flows: Arr.map(answers.flows, flowRefOf) },
})

const act =
	(timing: ReturnType<typeof timingOf>) =>
	(model: RuleEditorModel, action: EditorAction): RuleEditorModel => {
		switch (action._tag) {
			case "StartBlank":
				return { ...model, isTemplatesOpen: false }
			case "Expand":
				return expandCard(model, action.card)
			case "Field":
				return editForm(model, timing, (form) => F.setText(form, action.field, action.value))
			case "Escalation":
				return editForm(model, timing, (form) =>
					F.setEscalationField(form, action.field, action.value),
				)
			case "AddCritical":
				return editForm(model, timing, F.addCriticalTier)
			case "Kind":
				return switchKind(model, timing, action.kind)
			case "Save": {
				const step = pressSave(model, timing)
				return step._tag === "Ignored" ? model : step.model
			}
			case "Touch":
				return touched(model, action.id)
			case "DryRun": {
				const started = startTest(model, false)
				return Option.match(started, {
					onNone: () => model,
					onSome: ({ model: testing, key }) =>
						action.answer === undefined
							? testing
							: { ...testing, test: null, dryRun: { key, ...action.answer } },
				})
			}
			case "OpenNotes":
				return { ...model, isNotesOpen: true }
			case "ToggleTemplate":
				return { ...model, isMessageTemplateOpen: !model.isMessageTemplateOpen }
			case "ToggleSql":
				return { ...model, isSqlCollapsed: !model.isSqlCollapsed }
			case "TagDraft":
				return { ...model, tagDraft: action.value }
		}
	}

/** The Model the answers imply: the draft built from them, its preview's answer, and what the viewer did. */
export const ruleEditorSeed = (answers: EditorAnswers): RuleEditorModel => {
	const inputs = fixtureInputs(answers)
	const opened = followRows({ ...ENTRY_MODEL, draftId: DRAFT_ID, nowMs: NOW }, inputs)
	const timing = timingOf(answers.preview)
	const previewed = answers.preview === undefined ? opened : withMissingCardsOpen(opened, timing)
	const acted = Arr.reduce(answers.ui ?? [], previewed, act(timing))
	const edited = answers.editedPreview ?? answers.preview
	return edited === undefined ? acted : withMissingCardsOpen(acted, timingOf(edited))
}

const rows = <A>(value: ReadonlyArray<A> | undefined) =>
	value === undefined ? Stream.never : Stream.make({ _tag: "Rows" as const, rows: value })

const previewRead = (answer: PreviewAnswer) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(responseOf(answer) ?? previewOf(windowMs))
			: Effect.fail({ message: answer.failed })

/** Every read answered as `answers` says; writes never answer. */
export const ruleEditorFixtureData = (answers: EditorAnswers) => {
	// The first draft's preview answers `preview`; an edited draft's, `editedPreview`.
	const opened = followRows({ ...ENTRY_MODEL, draftId: DRAFT_ID, nowMs: NOW }, fixtureInputs(answers))
	const firstPayload =
		opened.form === null
			? null
			: Option.getOrNull(Option.map(previewPayload(opened.form, fixtureWindow), encodeJson))
	return Layer.mergeAll(
		AlertRuleRows.toLayer(() =>
			answers.isRulesLoadFailed === true
				? Stream.make({ _tag: "Unavailable" as const })
				: rows(answers.rules),
		),
		AlertRuleStateRows.toLayer(() => Stream.never),
		AlertIncidentRows.toLayer(() => rows(answers.incidents)),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		SourceDashboard.toLayer(() =>
			answers.dashboards === undefined
				? Stream.never
				: answers.dashboards === "failed"
					? Stream.make({ _tag: "Failed" as const })
					: Stream.make({ _tag: "Found" as const, document: answers.dashboards[0] ?? null }),
		),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		ListChatConnectors.toLayer(() =>
			answers.connectors === undefined ? Effect.never : Effect.succeed(answers.connectors),
		),
		RefreshChatConnectors.toLayer(() => Effect.void),
		ListEscalationChains.toLayer(() =>
			answers.chains === undefined
				? Effect.never
				: answers.chains === null
					? Effect.fail(toLoadFailure(new globalThis.Error("The API is down")))
					: Effect.succeed(answers.chains),
		),
		ReadAutocompleteLookups.toLayer(() => Effect.never),
		ListMetricOptions.toLayer(() => Effect.never),
		ReadMetricKeys.toLayer(() => Effect.never),
		RulePreview.toLayer(({ payload }) =>
			previewRead(
				encodeJson(payload) === firstPayload
					? answers.preview
					: (answers.editedPreview ?? answers.preview),
			),
		),
		LoadChartRuntime.toLayer(() => (answers.isChartReady === true ? Effect.succeed({}) : Effect.never)),
		ReadThemeColors.toLayer(() => (answers.isChartReady === true ? Stream.make({}) : Stream.never)),
		GenerateDraftId.toLayer(() => Effect.never),
		RunRuleTest.toLayer(() => Effect.never),
		SaveRule.toLayer(() => Effect.never),
		RefreshEditorChains.toLayer(() => Effect.void),
		ListAlertFlows.toLayer(() =>
			answers.flows === undefined
				? Effect.never
				: answers.flows === null
					? Effect.fail(toLoadFailure(new globalThis.Error("The API is down")))
					: Effect.succeed(answers.flows),
		),
		RefreshAlertFlows.toLayer(() => Effect.void),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const ruleEditorFixtureLayer = (answers: EditorAnswers) =>
	Layer.mergeAll(
		ruleEditorFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at UTC on a desktop viewport, its grants read from the session. */
export const ruleEditorFixtureProps = (orgId: string, answers: EditorAnswers) => ({
	search: answers.search ?? {},
	context: fixtureNativeContext({
		orgId,
		timeZone: UTC,
		requiresSession: true,
		hasAlertFlows: answers.hasAlertFlows ?? false,
	}),
	media: DESKTOP_MEDIA,
})

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const ruleEditorIslandFixturePage = (answers: EditorAnswers) =>
	seededRuleEditorPage(ruleEditorSeed(answers)).pipe(
		Component.provide([ruleEditorFixtureData(answers), ...appRequestsLayer]),
	)
