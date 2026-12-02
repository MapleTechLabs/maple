// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/team`: props, Model, messages, reads, and the Commands that answer. */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { epochWindow } from "../../../../page/code-review/kit/api"
import type { PresetValue } from "../../../../page/kit/time-controls"
import { CodeReviewTeamSearch, CodeReviewTeamSort } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	type CodeReviewWindow,
	GetCodeReviewTeam,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"

export const TeamProps = nativePageProps({ search: CodeReviewTeamSearch })
export type TeamProps = typeof TeamProps.Type
export type Search = typeof CodeReviewTeamSearch.Type

/** A month: enough merged pull requests per person for a median to mean something. */
export const DEFAULT_PRESET: PresetValue = "1mo"
/** The id stem of the tab's selects and picker, as the Foldkit tab named them. */
export const FRAME_ID = "code-review-team"
export const ACTIVITY_CARD_ID = "code-review-team-activity"

export const TeamMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedClearFilters: {},
	ClickedSort: { sort: CodeReviewTeamSort },
	SelectedView: { view: Schema.Literals(["scorecard", "ranked"]) },
	PickedRepository: { value: Schema.String },
	/** The author select is never drawn here (the team is everyone); its pick changes nothing. */
	PickedOption: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
})
export type TeamMessage = typeof TeamMessage.Type

/** How long Reload shows its spinner. */
export const CompleteTeamReloadSpin = Command.make(
	"codeReview/CompleteTeamReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), TeamMessage.CompletedReloadSpin({ version })),
)

export const TeamModel = Schema.Struct({
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type TeamModel = typeof TeamModel.Type

export const ENTRY_MODEL: TeamModel = { refreshVersion: 0, isReloading: false }

/** The team read for the repository and window; none before the window resolves. */
const teamArgs = (props: TeamProps, window: AsyncResult.AsyncResult<CodeReviewWindow>) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				query: {
					...epochWindow(window.value.window),
					repositoryId: props.search.repo,
					timeZone: props.context.timeZone,
				},
			}
		: undefined

export const TeamDef = Html.component({
	name: "CodeReviewTeamPage",
	props: TeamProps,
	model: TeamModel,
	message: TeamMessage,
	queries: {
		window: {
			query: ResolveCodeReviewWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		github: { query: GithubStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		team: { query: GetCodeReviewTeam, args: ({ props, queries }) => teamArgs(props, queries.window) },
	},
})

export type Queries = Parameters<Parameters<typeof TeamDef.view>[0]>[0]["queries"]
export type H = Html.H<TeamMessage>
