// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's update: the model pick and default rules (one save queue), the switches, the dialog. */
import { PrReviewRepositoryConfig } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Option, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ShowToast } from "../../../app-requests"
import { completeSave, initRulesForm, updateRulesForm, viewOf } from "../rules-form/form"
import {
	RefreshGithubStatus,
	RefreshPrReviewConfig,
	RefreshPrReviewSettings,
	SaveCodeReviewRepoConfig,
	SaveCodeReviewSettings,
	SetCodeReviewPrReview,
} from "./commands"
import type { SettingsDef, SettingsModel } from "./def"
import {
	activeRepositories,
	baseSettings,
	canManage,
	currentModel,
	DEFAULT_MODEL,
	defaultsOf,
	enqueueSave,
	isModel,
	modelLabel,
	serverValueOf,
	settingsOf,
	settleSave,
	statusOf,
	withDefaults,
	withModel,
} from "./model"
import { pinOnce } from "./repositories"

type Update = Parameters<typeof SettingsDef.make>[0]["update"]

// One instance, so the form's "the config changed" check does not fire on every answer.
export const EMPTY_CONFIG = new PrReviewRepositoryConfig({})

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** `errorMessage`: the failure's own message unless it is the generic one. */
const messageOf = (failure: LoadFailure, fallback: string) =>
	isUnexpectedError(failure) ? fallback : failure.message

type Send = ReturnType<typeof enqueueSave>["send"]

const saveOf = (send: NonNullable<Send>) => SaveCodeReviewSettings.make(send)

export const settingsUpdate: Update = {
	// The server has caught up with this tab's writes once none is in flight.
	ArrivedSettings: ($) =>
		$.model.savingSettings === null
			? $.evolve({ localSettings: null, confirmedSettings: null })
			: $.model,
	ArrivedStatus: ($, { status }) =>
		$.evolve({
			optimistic: Rec.fromEntries(
				Arr.filter(
					Rec.toEntries($.model.optimistic),
					([id, entry]) => serverValueOf(status, id) === entry.server,
				),
			),
			repoList: pinOnce($.model.repoList, activeRepositories(status)),
		}),
	ClickedRetrySettings: ($) => $.run(RefreshPrReviewSettings.make({})),
	ClickedRetryStatus: ($) => $.run(RefreshGithubStatus.make({})),
	PickedModel: ($, { value }) => {
		const { model, queries } = $
		if (settingsOf(queries) === null) return model
		if (
			value === currentModel(baseSettings(model, queries)) ||
			model.isSavingModel ||
			!canManage(queries)
		)
			return model
		const picked = isModel(value) ? value : undefined
		const queued = enqueueSave(
			{ ...model, isSavingModel: true },
			"model",
			modelLabel(picked ?? DEFAULT_MODEL),
			withModel(baseSettings(model, queries), picked),
		)
		return queued.send === null ? $.set(queued.model) : $.set(queued.model).run(saveOf(queued.send))
	},
	SettledSaveSettings: ($, { purpose, label, failure }) => {
		const isFailure = failure !== null
		const form = $.model.defaultsForm
		const before: SettingsModel =
			purpose === "model"
				? { ...$.model, isSavingModel: false }
				: {
						...$.model,
						defaultsForm: completeSave(
							form,
							failure === null
								? Option.none()
								: Option.some(messageOf(failure, "Couldn't save the default rules")),
						),
					}
		const settled = settleSave(before, $.queries, purpose, isFailure)
		const next = $.set(settled.model)
		const sent =
			settled.send !== null
				? next.run(saveOf(settled.send))
				: settled.reread
					? next.run(RefreshPrReviewSettings.make({}))
					: next
		if (purpose === "model")
			return failure === null
				? sent.run(toast("success", `Reviews now run on ${label}`))
				: sent.run(toast("error", "Couldn't save the review model", failure.message))
		return failure === null ? sent.run(toast("success", "Default review rules saved")) : sent
	},
	GotDefaultsForm: ($, { message }) => {
		const { model, queries } = $
		const step = updateRulesForm(
			viewOf(model.defaultsForm, defaultsOf(queries) ?? EMPTY_CONFIG, null),
			message,
		)
		const next: SettingsModel = { ...model, defaultsForm: step.model }
		if (step.save === null) return $.set(next)
		const queued = enqueueSave(
			next,
			"defaults",
			"",
			withDefaults(baseSettings(model, queries), step.save),
		)
		return queued.send === null ? $.set(queued.model) : $.set(queued.model).run(saveOf(queued.send))
	},
	ChangedRepoSearch: ($, { value }) => $.evolve({ repoList: { ...$.model.repoList, search: value } }),
	PickedRepoFilter: ($, { filter }) => $.evolve({ repoList: { ...$.model.repoList, filter } }),
	ClickedShowAllRepos: ($) => $.evolve({ repoList: { ...$.model.repoList, search: "", filter: "all" } }),
	ToggledRepo: ($, { repositoryId, isEnabled }) =>
		$.model.busy.includes(repositoryId) || !canManage($.queries)
			? $.model
			: $.evolve({
					optimistic: {
						...$.model.optimistic,
						[repositoryId]: {
							isEnabled,
							server: serverValueOf(statusOf($.queries), repositoryId) ?? !isEnabled,
						},
					},
					busy: [...$.model.busy, repositoryId],
				}).run(SetCodeReviewPrReview.make({ repositoryId, isEnabled })),
	SettledSetPrReview: ($, { repositoryId, failure }) => {
		const busy = Arr.filter($.model.busy, (id) => id !== repositoryId)
		if (failure !== null)
			return $.evolve({
				busy,
				optimistic: Rec.fromEntries(
					Arr.filter(Rec.toEntries($.model.optimistic), ([id]) => id !== repositoryId),
				),
			}).run(toast("error", "Couldn't change pull request reviews", failure.message))
		// No success toast: the switch already shows the state, and a toast over the
		// bottom-right rows (held open while hovered) blocks toggling the next repo.
		return $.evolve({ busy }).run(RefreshGithubStatus.make({}))
	},
	ClickedConfigure: ($, { repositoryId }) =>
		$.evolve({
			isDialogOpen: true,
			configuring: repositoryId,
			repoForm: initRulesForm(`code-review-${repositoryId}`, "repository"),
		}),
	// The closed dialog drops its form: the next open builds it again.
	ClosedRepoDialog: ($) => $.evolve({ isDialogOpen: false, repoForm: null }),
	GotRepoForm: ($, { message }) => {
		const { model, queries } = $
		const form = model.repoForm
		if (form === null || !AsyncResult.isSuccess(queries.repoConfig)) return model
		const step = updateRulesForm(
			viewOf(form, queries.repoConfig.value.config, defaultsOf(queries)),
			message,
		)
		const next = $.evolve({ repoForm: step.model })
		if (step.save === null) return next
		const config = step.save
		return Option.match(
			Arr.findFirst(activeRepositories(statusOf(queries)), (repo) => repo.id === model.configuring),
			{
				onNone: () => next,
				onSome: (repo) =>
					next.run(
						SaveCodeReviewRepoConfig.make({
							repositoryId: repo.id,
							fullName: repo.fullName,
							config,
						}),
					),
			},
		)
	},
	SettledSaveRepoConfig: ($, { repositoryId, fullName, failure }) => {
		// Per-row dialog: another repository's form only gets the success toast.
		if ($.model.configuring !== repositoryId)
			return failure === null ? $.run(toast("success", `Rules saved for ${fullName}`)) : $.model
		const form = $.model.repoForm
		const next = $.evolve({
			repoForm:
				form === null
					? null
					: completeSave(
							form,
							failure === null
								? Option.none()
								: Option.some(messageOf(failure, "Couldn't save the repository's rules")),
						),
		})
		return failure === null
			? next.run(RefreshPrReviewConfig.make({})).run(toast("success", `Rules saved for ${fullName}`))
			: next
	},
}
