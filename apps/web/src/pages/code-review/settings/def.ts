// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/settings`: props, Model, messages and reads. */
import { GithubIntegrationStatus, PrReviewOrgSettings, VcsRepositoryId } from "@maple/domain/http"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { initOpportunity, OpportunityState } from "../kit/Opportunity"
import { initRepoList, RepoFilter, RepoListState } from "./repositories"
import { nativePageProps } from "../../../context"
import { GetPrReviewConfig, GetPrReviewSettings } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { initRulesForm, RulesFormMessage, RulesFormModel } from "../rules-form/form"

export const SettingsProps = nativePageProps({})
export type SettingsProps = typeof SettingsProps.Type

export const SavePurpose = Schema.Literals(["model", "defaults"])
export type SavePurpose = typeof SavePurpose.Type

export const DEFAULTS_FORM_ID = "code-review-defaults"
export const MODEL_SELECT_ID = "code-review-model"
export const REPO_DIALOG_ID = "code-review-repo-rules"

export const SettingsModel = Schema.Struct({
	isSavingModel: Schema.Boolean,
	/** The settings as this tab has written them (in flight or queued); every save is built from it. */
	localSettings: Schema.NullOr(PrReviewOrgSettings),
	/** The settings row is written whole, so saves run one at a time: the one in flight, then the queue. */
	savingSettings: Schema.NullOr(SavePurpose),
	/** The settings the save in flight sent, and the last ones the server confirmed (null: the read). */
	sentSettings: Schema.NullOr(PrReviewOrgSettings),
	confirmedSettings: Schema.NullOr(PrReviewOrgSettings),
	queuedSaves: Schema.Array(Schema.Struct({ purpose: SavePurpose, label: Schema.String })),
	defaultsForm: RulesFormModel,
	repoList: RepoListState,
	/**
	 * A repository row's optimistic switch and the server value it was flipped from: a fresh server
	 * value wins, an unchanged one keeps the switch where the user put it.
	 */
	optimistic: Schema.Record(
		Schema.String,
		Schema.Struct({ isEnabled: Schema.Boolean, server: Schema.Boolean }),
	),
	busy: Schema.Array(Schema.String),
	isDialogOpen: Schema.Boolean,
	configuring: Schema.NullOr(VcsRepositoryId),
	/** The open dialog's form; the closed dialog drops it, so the next open starts again. */
	repoForm: Schema.NullOr(RulesFormModel),
	opportunity: OpportunityState,
	/** This visit reported `code_review_settings_viewed`. */
	isViewTracked: Schema.Boolean,
})
export type SettingsModel = typeof SettingsModel.Type

export const ENTRY_MODEL: SettingsModel = {
	isSavingModel: false,
	localSettings: null,
	savingSettings: null,
	sentSettings: null,
	confirmedSettings: null,
	queuedSaves: [],
	defaultsForm: initRulesForm(DEFAULTS_FORM_ID, "organization"),
	repoList: initRepoList(),
	optimistic: {},
	busy: [],
	isDialogOpen: false,
	configuring: null,
	repoForm: null,
	opportunity: initOpportunity(),
	isViewTracked: false,
}

export const SettingsMessage = UiSchema.TaggedEnum({
	ArrivedSettings: {},
	ArrivedStatus: { status: GithubIntegrationStatus },
	ClickedRetrySettings: {},
	ClickedRetryStatus: {},
	PickedModel: { value: Schema.String },
	SettledSaveSettings: {
		purpose: SavePurpose,
		label: Schema.String,
		failure: Schema.NullOr(LoadFailure),
	},
	GotDefaultsForm: { message: RulesFormMessage },
	ChangedRepoSearch: { value: Schema.String },
	PickedRepoFilter: { filter: RepoFilter },
	ClickedShowAllRepos: {},
	ToggledRepo: { repositoryId: VcsRepositoryId, fullName: Schema.String, isEnabled: Schema.Boolean },
	SettledSetPrReview: { repositoryId: VcsRepositoryId, failure: Schema.NullOr(LoadFailure) },
	ClickedConfigure: { repositoryId: VcsRepositoryId },
	ClickedReviewOpportunity: {},
	SettledReviewOpportunity: { failure: Schema.NullOr(LoadFailure) },
	ClosedRepoDialog: {},
	GotRepoForm: { message: RulesFormMessage },
	SettledSaveRepoConfig: {
		repositoryId: VcsRepositoryId,
		fullName: Schema.String,
		failure: Schema.NullOr(LoadFailure),
	},
})
export type SettingsMessage = typeof SettingsMessage.Type

export const SettingsDef = Html.component({
	name: "CodeReviewSettingsPage",
	props: SettingsProps,
	model: SettingsModel,
	message: SettingsMessage,
	queries: {
		settings: {
			query: GetPrReviewSettings,
			args: ({ props }) => ({ orgId: props.context.orgId }),
			onChange: (result) =>
				AsyncResult.isSuccess(result) ? SettingsMessage.ArrivedSettings() : undefined,
		},
		// The repositories are read once the settings are in.
		github: {
			query: GithubStatus,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.settings) ? { orgId: props.context.orgId } : undefined,
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? SettingsMessage.ArrivedStatus({ status: result.value })
					: undefined,
		},
		repoConfig: {
			query: GetPrReviewConfig,
			args: ({ props, model }) =>
				model.configuring === null
					? undefined
					: { orgId: props.context.orgId, repositoryId: model.configuring },
		},
		grants: { query: ReadSessionGrants, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

export type Queries = Parameters<Parameters<typeof SettingsDef.view>[0]>[0]["queries"]
export type H = Html.H<SettingsMessage>
