// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab on fixture data, for its tests and lab entries: no API, no writes. */
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { GetPrReviewConfig, GetPrReviewSettings } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { failure } from "../analytics/states"
import { stateFromConfig } from "../rules-form/state"
import { initRulesForm } from "../rules-form/form"
import {
	RefreshGithubStatus,
	RefreshPrReviewConfig,
	RefreshPrReviewSettings,
	ReviewOpportunityRepos,
	SaveCodeReviewRepoConfig,
	SaveCodeReviewSettings,
	SetCodeReviewPrReview,
} from "./commands"
import { DEFAULTS_FORM_ID, ENTRY_MODEL, SettingsDef, type SettingsModel } from "./def"
import { initOpportunity, TrackCodeReview } from "../kit/Opportunity"
import { activeRepositories } from "./model"
import { settingsImpl } from "./SettingsPage"
import type { Answer, SettingsAnswers } from "./states"
import { EMPTY_CONFIG } from "./update"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The reads, answered as `answers` says. */
export const settingsFixtureReads = (answers: SettingsAnswers) =>
	Layer.mergeAll(
		GetPrReviewSettings.toLayer(() => answer(answers.settings)),
		GithubStatus.toLayer(() => answer(answers.github)),
		GetPrReviewConfig.toLayer(() => answer(answers.configure?.config)),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
	)

/** The writes, answered without a server: each settles as saved. */
export const settingsFixtureWrites = Layer.mergeAll(
	SaveCodeReviewSettings.toLayer(() => Effect.never),
	SetCodeReviewPrReview.toLayer(() => Effect.never),
	ReviewOpportunityRepos.toLayer(() => Effect.never),
	TrackCodeReview.toLayer(() => Effect.void),
	SaveCodeReviewRepoConfig.toLayer(() => Effect.never),
	RefreshPrReviewSettings.toLayer(() => Effect.void),
	RefreshGithubStatus.toLayer(() => Effect.void),
	RefreshPrReviewConfig.toLayer(() => Effect.void),
)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const settingsFixtureLayer = (answers: SettingsAnswers) =>
	Layer.mergeAll(
		settingsFixtureReads(answers),
		settingsFixtureWrites,
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport, with the org's AI card gate. */
export const settingsFixtureProps = (orgId: string, aiCardGate: "trial" | "no_plan" | null = null) => ({
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), aiCardGate },
	media: DESKTOP_MEDIA,
})

/** The Model the answers' steps leave: edits, saves in flight, a switch, the open dialog. */
export const settingsSeed = (answers: SettingsAnswers): SettingsModel => {
	const settings =
		answers.settings !== undefined && "ok" in answers.settings ? answers.settings.ok.settings : null
	const status = answers.github !== undefined && "ok" in answers.github ? answers.github.ok : null
	const repositories = activeRepositories(status)
	const config = settings?.defaults ?? EMPTY_CONFIG
	const edit = answers.defaultsEdit
	const edited = edit === undefined ? null : { ...stateFromConfig("organization", config), ...edit }
	const busy = answers.busyRepo === undefined ? undefined : repositories[answers.busyRepo]
	const configuring = answers.configure === undefined ? undefined : repositories[answers.configure.repo]
	return {
		...ENTRY_MODEL,
		isSavingModel: answers.isSavingModel === true,
		savingSettings:
			answers.isSavingModel === true ? "model" : answers.defaultsSave === "saving" ? "defaults" : null,
		defaultsForm: {
			...initRulesForm(DEFAULTS_FORM_ID, "organization"),
			edited,
			basis: edited === null ? null : config,
			submitted: answers.defaultsSave === undefined ? null : edited,
			isSaving: answers.defaultsSave === "saving",
			error: answers.defaultsSave === "failed" ? failure.message : null,
		},
		repoList: {
			search: answers.repoSearch ?? "",
			filter: answers.repoFilter ?? "all",
			pinned: null,
		},
		optimistic:
			busy === undefined
				? {}
				: { [busy.id]: { isEnabled: !busy.prReviewEnabled, server: busy.prReviewEnabled } },
		busy: busy === undefined ? [] : [busy.id],
		isDialogOpen: configuring !== undefined,
		configuring: configuring?.id ?? null,
		repoForm:
			configuring === undefined ? null : initRulesForm(`code-review-${configuring.id}`, "repository"),
		opportunity: {
			...initOpportunity(),
			phase: answers.opportunity ?? "idle",
			error: answers.opportunity === "failed" ? failure.message : null,
		},
	}
}

/** The page entered over `seed`. */
export const seededSettingsPage = (seed: SettingsModel = ENTRY_MODEL) =>
	SettingsDef.make({ ...settingsImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const settingsIslandFixturePage = (answers: SettingsAnswers) =>
	seededSettingsPage(settingsSeed(answers)).pipe(
		Component.provide([settingsFixtureReads(answers), settingsFixtureWrites, ...appRequestsLayer]),
	)
