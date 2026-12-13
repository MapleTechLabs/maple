// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Settings tab's writes and re-reads. A write answers with its settled message and invalidates
 * nothing: the page asks for the re-read once its own order allows (the settings after the last
 * queued save), as the Foldkit tab did.
 */
import {
	GithubPrReviewConfigRequest,
	GithubPrReviewSettingsRequest,
	GithubSetPrReviewRequest,
	PrReviewOrgSettings,
	PrReviewRepositoryConfig,
	VcsRepositoryId,
} from "@maple/domain/http"
import { Command } from "effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { PrReviewConfigTag, PrReviewSettingsTag } from "../../../queries/code-review"
import { IntegrationStatusTag } from "../../../queries/integrations"
import { reviewRepositories, ReviewRepositoryIds, TrackCodeReview, trackToggled } from "../kit/Opportunity"
import { SavePurpose, SettingsMessage as Msg } from "./def"

/** `githubSetPrReviewSettings`: the settings are one row, written whole. */
export class SaveCodeReviewSettings extends Command.Service<SaveCodeReviewSettings>()(
	"codeReview/SaveSettings",
	{
		args: { purpose: SavePurpose, label: Schema.String, settings: PrReviewOrgSettings },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ purpose, label, settings }) =>
					api.integrations
						.githubSetPrReviewSettings({
							payload: new GithubPrReviewSettingsRequest({ settings }),
						})
						.pipe(
							Effect.match({
								onSuccess: () => Msg.SettledSaveSettings({ purpose, label, failure: null }),
								onFailure: (error) =>
									Msg.SettledSaveSettings({
										purpose,
										label,
										failure: toLoadFailure(error),
									}),
							}),
						),
		),
	)
}

/** `githubSetPrReview`: turns reviews on or off for one repository. */
export class SetCodeReviewPrReview extends Command.Service<SetCodeReviewPrReview>()(
	"codeReview/SetPrReview",
	{
		args: { repositoryId: VcsRepositoryId, isEnabled: Schema.Boolean },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ repositoryId, isEnabled }) =>
					api.integrations
						.githubSetPrReview({
							params: { repositoryId },
							payload: new GithubSetPrReviewRequest({ enabled: isEnabled }),
						})
						.pipe(
							Effect.match({
								onSuccess: (): LoadFailure | null => null,
								onFailure: (error): LoadFailure | null => toLoadFailure(error),
							}),
							Effect.tap((failure) => trackToggled("settings", isEnabled, 1, failure)),
							Effect.map((failure) => Msg.SettledSetPrReview({ repositoryId, failure })),
						),
		),
	)
}

/** `githubSetPrReviewMany`: the opportunity card turns review on for its repositories at once. */
export class ReviewOpportunityRepos extends Command.Service<ReviewOpportunityRepos>()(
	"codeReview/ReviewOpportunity",
	{ args: { repositoryIds: ReviewRepositoryIds }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ repositoryIds }) =>
					Effect.map(reviewRepositories(api, repositoryIds), (failure) =>
						Msg.SettledReviewOpportunity({ failure }),
					),
		),
	)
}

/** `githubSetPrReviewConfig`: one repository's rules. */
export class SaveCodeReviewRepoConfig extends Command.Service<SaveCodeReviewRepoConfig>()(
	"codeReview/SaveRepoConfig",
	{
		args: { repositoryId: VcsRepositoryId, fullName: Schema.String, config: PrReviewRepositoryConfig },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ repositoryId, fullName, config }) =>
					api.integrations
						.githubSetPrReviewConfig({
							params: { repositoryId },
							payload: new GithubPrReviewConfigRequest({ config }),
						})
						.pipe(
							Effect.match({
								onSuccess: () =>
									Msg.SettledSaveRepoConfig({ repositoryId, fullName, failure: null }),
								onFailure: (error) =>
									Msg.SettledSaveRepoConfig({
										repositoryId,
										fullName,
										failure: toLoadFailure(error),
									}),
							}),
						),
		),
	)
}

/** The settings read again: after the last queued save, and Try again. */
export class RefreshPrReviewSettings extends Command.Service<RefreshPrReviewSettings>()(
	"codeReview/RefreshSettings",
	{ invalidates: () => [PrReviewSettingsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The GitHub status read again: after a repository's switch, and Try again. */
export class RefreshGithubStatus extends Command.Service<RefreshGithubStatus>()(
	"codeReview/RefreshGithubStatus",
	{
		invalidates: () => [IntegrationStatusTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The open repository's rules read again after its save. */
export class RefreshPrReviewConfig extends Command.Service<RefreshPrReviewConfig>()(
	"codeReview/RefreshRepoConfig",
	{
		invalidates: () => [PrReviewConfigTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const settingsCommandLayers = [
	SaveCodeReviewSettings.layer,
	SetCodeReviewPrReview.layer,
	ReviewOpportunityRepos.layer,
	TrackCodeReview.layer,
	SaveCodeReviewRepoConfig.layer,
	RefreshPrReviewSettings.layer,
	RefreshGithubStatus.layer,
	RefreshPrReviewConfig.layer,
] as const
