// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's view (Effect UI): reviewer, default rules, repositories and the repository dialog. */
import type { AiCardGate } from "@maple/domain/billing"
import type { View } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Select, SelectView } from "@maple/views/kit/Select"
import { Typography } from "@maple/views/kit/Typography"
import { isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { denialReason } from "../../../kit/session-grants"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { CodeReviewLayout } from "../kit/Layout"
import { OpportunityCard, opportunityOf } from "../kit/Opportunity"
import { Bar } from "../kit/Skeletons"
import { viewOf } from "../rules-form/form"
import { RulesForm } from "../rules-form/RulesForm"
import { RulesFormSkeleton } from "../rules-form/skeleton"
import {
	type H,
	MODEL_SELECT_ID,
	type Queries,
	REPO_DIALOG_ID,
	type SettingsMessage,
	type SettingsModel,
	SettingsMessage as Msg,
} from "./def"
import {
	activeRepositories,
	canAutoApprove,
	canManage,
	currentModel,
	DEFAULT_MODEL,
	DEFAULT_MODEL_LABEL,
	defaultsOf,
	isRepoEnabled,
	MODEL_OPTIONS,
	settingsOf,
	statusOf,
} from "./model"
import { ManageAccessLink, RepositoryList } from "./repositories"
import { EMPTY_CONFIG } from "./update"
import { ModelRow, NotConnected, RepositoryListSkeleton, WithSlowNote } from "./view-parts"

const MODEL_ENTRIES = [
	{ _tag: "Item" as const, item: { value: DEFAULT_MODEL, label: DEFAULT_MODEL_LABEL } },
	...Arr.map(MODEL_OPTIONS, (model) => ({
		_tag: "Item" as const,
		item: { value: model.id, label: model.label },
	})),
]

const failureOf = <A>(result: AsyncResult.AsyncResult<A, unknown>) =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure) => toLoadFailure(failure),
		onDefect: (defect) => toLoadFailure(defect),
		onSuccess: () => null,
	})

const ModelSetting = (h: H, model: SettingsModel, queries: Queries) => {
	const settings = settingsOf(queries)
	const isEditor = canManage(queries)
	// Controlled by the saved value: the trigger shows it until the refetch says otherwise.
	const value = settings === null ? DEFAULT_MODEL : currentModel(settings)
	return ModelRow(
		h,
		Select(h, {
			key: MODEL_SELECT_ID,
			props: { id: MODEL_SELECT_ID, value, entries: MODEL_ENTRIES },
			onEmit: { ChangedValue: ({ value: picked }) => Msg.PickedModel({ value: picked }) },
			view: (select) => {
				const parts = h.div.class("contents").children(
					SelectView(h, select, {
						entries: MODEL_ENTRIES,
						size: "sm",
						ariaLabel: "Review model",
						className: "w-56",
						isDisabled: !isEditor || model.isSavingModel,
					}),
				)
				return isEditor ? parts : LockedControl(h, denialReason("code_review:configure"), parts)
			},
		}),
	)
}

const Repositories = (h: H, model: SettingsModel, queries: Queries) => {
	const failure = failureOf(queries.github)
	if (failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load repositories",
			onRetry: Msg.ClickedRetryStatus(),
		})
	const status = statusOf(queries)
	if (status === null) return RepositoryListSkeleton(h, ManageAccessLink(h))
	const repositories = activeRepositories(status)
	if (!status.connected || repositories.length === 0) return NotConnected(h, status.connected)
	return RepositoryList(h, {
		repositories,
		state: model.repoList,
		canEdit: canManage(queries),
		busy: model.busy,
		isEnabled: (repo) => isRepoEnabled(model, repo),
		onSearch: (value) => Msg.ChangedRepoSearch({ value }),
		onFilter: (filter) => Msg.PickedRepoFilter({ filter }),
		onShowAll: Msg.ClickedShowAllRepos(),
		onToggle: (repo) =>
			Msg.ToggledRepo({
				repositoryId: repo.id,
				fullName: repo.fullName,
				isEnabled: !isRepoEnabled(model, repo),
			}),
		onConfigure: (repo) => Msg.ClickedConfigure({ repositoryId: repo.id }),
	})
}

/** The repository dialog: skeleton, the error line, or the repository's rules form. */
const RepoConfigBody = (h: H, model: SettingsModel, queries: Queries) => {
	const failure = failureOf(queries.repoConfig)
	if (failure !== null)
		return Typography(h, { size: "xs", tone: "error", as: "p" })
			.attr("role", "alert")
			.children(isUnexpectedError(failure) ? "Couldn't load the repository's rules." : failure.message)
	if (!AsyncResult.isSuccess(queries.repoConfig)) return RulesFormSkeleton(h, "repository")
	if (model.repoForm === null) return null
	return RulesForm(
		h,
		viewOf(model.repoForm, queries.repoConfig.value.config, defaultsOf(queries)),
		{
			canEdit: canManage(queries),
			canAutoApprove: canAutoApprove(queries),
			// A repository Maple cannot find in its list is treated as public.
			isPublic: !Arr.some(
				activeRepositories(statusOf(queries)),
				(repo) => repo.id === model.configuring && repo.isPrivate,
			),
		},
		(message) => Msg.GotRepoForm({ message }),
	)
}

const RepoDialog = (h: H, model: SettingsModel, queries: Queries) => {
	const repoName = Option.match(
		Arr.findFirst(
			activeRepositories(statusOf(queries)),
			(candidate) => candidate.id === model.configuring,
		),
		{ onNone: () => "", onSome: (repo) => repo.fullName },
	)
	return Dialog(h, {
		key: REPO_DIALOG_ID,
		props: { id: REPO_DIALOG_ID, kind: "dialog", open: model.isDialogOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedRepoDialog() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "sm:max-w-2xl", hasDescription: true })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", REPO_DIALOG_ID).children("Repository rules"),
					DialogDescription(h, "dialog", REPO_DIALOG_ID).children(
						`${repoName}. Anything left on the organization default follows the default review rules.`,
					),
				),
				DialogPanel(h, "dialog", REPO_DIALOG_ID).children(RepoConfigBody(h, model, queries)),
			) ?? h.text(""),
	})
}

type SectionBodies<R> = Readonly<{
	reviewer: ReadonlyArray<View.Content<SettingsMessage, R>>
	defaults: ReadonlyArray<View.Content<SettingsMessage, R>>
	repositories: ReadonlyArray<View.Content<SettingsMessage, R>>
}>

/** The page's three sections at the settings column width, filled with content or its skeleton. */
const Sections = <R>(h: H, bodies: SectionBodies<R>, lead?: View.Content<SettingsMessage, R> | false) =>
	h.div.class("max-w-4xl").children(
		lead,
		SettingsSections(h, [
			SettingsSection(
				h,
				{
					id: "code-review-settings-reviewer",
					title: "Reviewer",
					description: ["The model every review and reply in this organization runs on."],
					framed: false,
				},
				bodies.reviewer,
			),
			SettingsSection(
				h,
				{
					id: "code-review-settings-defaults",
					title: "Default review rules",
					description: [
						"Every repository starts from these. A repository can override any of them.",
					],
					framed: true,
				},
				bodies.defaults,
			),
			SettingsSection(
				h,
				{
					id: "code-review-settings-repositories",
					title: "Repositories",
					description: ["Pick which repositories get reviews, and tune any of them on its own."],
					framed: false,
				},
				bodies.repositories,
			),
		]),
	)

/** The opportunity card once the repositories are in and some open pull requests unreviewed. */
const Opportunity = (h: H, model: SettingsModel, queries: Queries, aiCardGate: AiCardGate | null) => {
	const opportunity = opportunityOf(statusOf(queries))
	return (
		opportunity !== null &&
		OpportunityCard(h, {
			opportunity,
			state: model.opportunity,
			aiCardGate,
			canEdit: canManage(queries),
			onReview: Msg.ClickedReviewOpportunity(),
			className: "mb-6",
		})
	)
}

const Content = (h: H, model: SettingsModel, queries: Queries, aiCardGate: AiCardGate | null) => {
	const failure = failureOf(queries.settings)
	if (failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load review settings",
			onRetry: Msg.ClickedRetrySettings(),
		})
	if (!AsyncResult.isSuccess(queries.settings))
		return Sections(h, {
			reviewer: [
				WithSlowNote(
					h,
					"Loading the review model",
					ModelRow(h, Bar(h, "h-8 w-56 rounded-lg sm:h-7")),
				),
			],
			defaults: [RulesFormSkeleton(h, "organization")],
			repositories: [RepositoryListSkeleton(h, ManageAccessLink(h), true)],
		})
	return Sections(
		h,
		{
			reviewer: [ModelSetting(h, model, queries)],
			defaults: [
				RulesForm(
					h,
					viewOf(model.defaultsForm, defaultsOf(queries) ?? EMPTY_CONFIG, null),
					{ canEdit: canManage(queries), canAutoApprove: canAutoApprove(queries) },
					(message) => Msg.GotDefaultsForm({ message }),
				),
			],
			repositories: [Repositories(h, model, queries)],
		},
		Opportunity(h, model, queries, aiCardGate),
	)
}

export const settingsView = (h: H, model: SettingsModel, queries: Queries, aiCardGate: AiCardGate | null) =>
	CodeReviewLayout(
		h,
		{
			active: "settings",
			search: {},
			notice: aiCardGate === null ? undefined : AiCardNotice(h, aiCardGate),
			overlay: RepoDialog(h, model, queries),
		},
		[Content(h, model, queries, aiCardGate)],
	)
