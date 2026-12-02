// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/$sourceId` on fixture data, for its tests and lab entries: writes never answer. */
import { Component } from "@effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { Effect, Layer, Stream } from "effect"
import { toPublicSourceId } from "../../../page/sources/kit/shared"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { ListSources } from "../../queries/sources"
import { hubFixtureData } from "../integrations/hub-fixtures"
import { awsLayer } from "../integrations/providers/aws-fixtures"
import { prometheusLayer } from "../integrations/providers/prometheus-fixtures"
import { ReadRetentionPolicy, RetryRetention } from "../settings/retention/RetentionTab"
import { SourceDetailDef } from "./detail/def"
import {
	DeleteSource,
	PauseSource,
	ResumeSourceDetail,
	RetrySource,
	RollSourceToken,
	SourceUsage,
} from "./detail/messages"
import { SaveSource, SaveSourceRetention } from "./detail/settings-messages"
import { initRetentionEdit } from "./detail/retention"
import { formOf } from "./detail/settings-model"
import { SettingsTab, SettingsTabDef, settingsTabImpl } from "./detail/SettingsTab"
import { sourceDetailImpl } from "./detail/SourceDetailPage"
import { SourceDetailView } from "./detail/view"
import { type DetailAnswers, listAnswerOf } from "./detail-states"
import { SOURCES_NOW } from "./fixture-data"

const answer = <A, E>(value: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	value === undefined ? Effect.never : "ok" in value ? Effect.succeed(value.ok) : Effect.fail(value.failed)

/** The page's reads as `answers` has them; every write never answers, so a test drives them itself. */
export const detailFixtureData = (answers: DetailAnswers, charts: "none" | "real" = "none") => {
	const statuses = answers.statuses ?? {}
	const list = listAnswerOf(answers)
	return Layer.mergeAll(
		hubFixtureData({ statuses, ...(answers.grants !== undefined && { grants: answers.grants }) }),
		prometheusLayer(statuses.scrapeTargets === undefined ? {} : { status: statuses.scrapeTargets }),
		awsLayer(statuses.aws === undefined ? {} : { status: statuses.aws }),
		ListSources.toLayer(() => (list === "pending" ? Effect.never : answer(list))),
		SourceUsage.toLayer(() => answer(answers.usage)),
		ReadRetentionPolicy.toLayer(() => answer(answers.retention)),
		RetryRetention.toLayer(() => Effect.void),
		// In tests the chart host never loads, so the usage chart draws its frame alone (as the baselines).
		charts === "real" ? LoadChartRuntime.layer : LoadChartRuntime.toLayer(() => Effect.never),
		charts === "real" ? ReadThemeColors.layer : ReadThemeColors.toLayer(() => Stream.never),
		PauseSource.toLayer(() => Effect.never),
		ResumeSourceDetail.toLayer(() => Effect.never),
		RollSourceToken.toLayer(() => Effect.never),
		DeleteSource.toLayer(() => Effect.never),
		RetrySource.toLayer(() => Effect.void),
		SaveSource.toLayer(() => Effect.never),
		SaveSourceRetention.toLayer(() => Effect.never),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const detailFixtureLayer = (answers: DetailAnswers) =>
	Layer.mergeAll(
		detailFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at the state's route, in `orgId` at UTC on a desktop viewport. */
export const detailFixtureProps = (orgId: string, answers: DetailAnswers) => ({
	sourceId: answers.source === null ? "nope" : toPublicSourceId(answers.source.id),
	search: answers.tab === undefined ? {} : { tab: answers.tab },
	context: {
		...fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: answers.grants !== undefined }),
		hasProfiling: answers.profiling === true,
	},
	media: DESKTOP_MEDIA,
})

/** The Settings tab with the state's edited name. */
const seededSettings = (answers: DetailAnswers): typeof SettingsTab =>
	answers.editedName === undefined
		? SettingsTab
		: SettingsTabDef.make({
				...settingsTabImpl,
				init: ($) =>
					$.set({
						...formOf($.props.source, $.props.hasProfiling),
						name: answers.editedName ?? "",
						retention: initRetentionEdit(),
						clockMs: null,
					}),
			})

/** The page with its clock read, and the dialogs, write and rolled token the state names. */
export const seededDetailPage = (answers: DetailAnswers) => {
	const parts = { Settings: seededSettings(answers) }
	return SourceDetailDef.make({
		...sourceDetailImpl,
		init: ($) =>
			$.set({
				nowMs: SOURCES_NOW,
				busy: answers.busy ?? null,
				rollOpen: answers.dialog === "roll",
				deleteOpen: answers.dialog === "delete",
				revealed:
					answers.rolled === undefined || answers.source === null
						? null
						: { sourceId: answers.source.id, secret: answers.rolled },
				chart: Chart.init(),
				removing: false,
			}),
		view: (h, model) => SourceDetailView(h, model, h.props, h.queries, parts),
	})
}

/** The page on fixture data with the real app requests, for the shell lab, which mounts it as an island. */
export const detailIslandFixturePage = (answers: DetailAnswers) =>
	seededDetailPage(answers).pipe(
		Component.provide([detailFixtureData(answers, "real"), ...appRequestsLayer]),
	)
