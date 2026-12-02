// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The attach-a-pull-request dialog: paste a link, or pick one of the connected repository's. */
import {
	type GithubIntegrationStatus,
	parsePullRequestUrl,
	type PullRequestSummary,
	type VcsPullRequestsResponse,
} from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Field, FieldLabel } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Input } from "@maple/views/kit/Input"
import { Select, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import { docsUrl } from "../../../page/kit/docs"
import { AppRoute, hrefOf } from "../../../route"
import { IssueMessage, type IssueModel } from "./messages"

type H = Html.H<IssueMessage>

const IN_FLIGHT_SOFT = "bg-severity-debug-a2 text-severity-debug"
const PULL_REQUEST_STATE_TONE = {
	open: IN_FLIGHT_SOFT,
	merged: TONE_SOFT.done,
	closed: TONE_SOFT.neutral,
} satisfies Record<PullRequestSummary["state"], string>

export type GithubState = Readonly<{
	isConnected: boolean
	repository: string | null
	repositories: GithubIntegrationStatus["repositories"]
}>

/** The connection and the picker's repository: the pick, the suggestion while the org has it, else the first. */
export const githubOf = (
	status: GithubIntegrationStatus | null,
	suggested: string | null,
	picked: string | null,
): GithubState => {
	const repositories = Arr.filter(status?.repositories ?? [], (repo) => repo.status === "active")
	const repository =
		picked ??
		(suggested !== null && Arr.some(repositories, (repo) => repo.fullName === suggested)
			? suggested
			: (repositories[0]?.fullName ?? null))
	return { isConnected: status?.state === "connected", repository, repositories }
}

const BARE_NUMBER = /^#?(\d+)$/

/** `#123`, `123` (with a repository) or a full PR URL. */
export const typedPullRequestUrl = (draft: string, repository: string | null): string | null => {
	const trimmed = Str.trim(draft)
	if (trimmed.length === 0) return null
	const parsed = parsePullRequestUrl(trimmed)
	if (parsed !== null) return parsed.url
	const bare = BARE_NUMBER.exec(trimmed)
	if (bare === null || repository === null) return null
	const number = Number.parseInt(bare[1] ?? "", 10)
	return Number.isSafeInteger(number) && number > 0
		? `https://github.com/${repository}/pull/${number}`
		: null
}

const matchesFilter = (pr: PullRequestSummary, filter: string): boolean => {
	const needle = Str.toLowerCase(Str.trim(filter))
	return (
		needle.length === 0 ||
		Str.includes(needle)(Str.toLowerCase(pr.title)) ||
		Str.includes(Str.replace("#", "")(needle))(String(pr.number)) ||
		Str.includes(needle)(Str.toLowerCase(pr.headRef)) ||
		Str.includes(needle)(Str.toLowerCase(pr.authorLogin ?? ""))
	)
}

const PasteField = (h: H, draft: string) =>
	h.div.class("space-y-2").children(
		Input(h, { id: "issue-attach-pr-url" })
			.attr("placeholder", "https://github.com/owner/repo/pull/123")
			.value(draft)
			.on("input", ({ value }) => IssueMessage.ChangedAttachDraft({ value })),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			TextLink(h, {
				href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })),
				tone: "inherit",
				className: "inline underline hover:no-underline active:no-underline",
			}).children("Connect GitHub"),
			" ",
			"to pick from your repositories instead of pasting a link.",
		),
		DocsLink(h, docsUrl("github"), "GitHub integration docs"),
	)

const PullRequestItem = (h: H, pr: PullRequestSummary): ReadonlyArray<View.Content<IssueMessage>> => [
	VStack(h, { gap: "0.5", shrink: true }).children(
		HStack(h, { gap: "2" }).children(
			Typography(h, { size: "xs", weight: "medium", truncate: true }).children(
				"#",
				String(pr.number),
				" ",
				pr.title,
			),
			Badge(h, {
				variant: "outline",
				className: cn("shrink-0", PULL_REQUEST_STATE_TONE[pr.state]),
			}).children(Str.capitalize(pr.isDraft && pr.state === "open" ? "draft" : pr.state)),
		),
		Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
			pr.headRef,
			pr.authorLogin ? ` · ${pr.authorLogin}` : null,
		),
	),
]

const FIELD_IDS = {
	control: "issue-attach-pr-input",
	label: "issue-attach-pr-label",
	error: "issue-attach-pr-error",
}

const fieldState = (isFilled: boolean, isFocused: boolean) => ({
	isInvalid: false,
	isDirty: false,
	isFilled,
	isFocused,
	isTouched: false,
})

const PickerField = (
	h: H,
	model: IssueModel,
	pullRequests: ReadonlyArray<PullRequestSummary>,
	typed: string | null,
) => {
	const state = fieldState(model.attachDraft !== "", model.isAttachOpen)
	const visible = Arr.filter(pullRequests, (pr) => matchesFilter(pr, model.attachDraft))
	const items = Arr.map(visible, (pr) => pr.url)
	const emptyText =
		typed !== null
			? "Press Enter to attach the pull request you typed"
			: pullRequests.length === 0
				? "No pull requests in this repository yet"
				: "No pull requests match"
	return Field(h, { className: "items-stretch gap-1.5", state }).children(
		FieldLabel(h, {
			ids: FIELD_IDS,
			className: typographyClass({ size: "xs", tone: "muted" }),
			state,
		}).children("Pull request"),
		Combobox(h, {
			key: `issue-attach-pr-picker-${model.attachOpening}`,
			props: { id: "issue-attach-pr-picker", mode: "single", items, selected: [], isUnfiltered: true },
			onEmit: (event) =>
				event._tag === "ChangedInput"
					? IssueMessage.ChangedAttachDraft({ value: event.value })
					: event._tag === "ChangedValue"
						? IssueMessage.PickedAttachPullRequest({ url: event.value })
						: undefined,
			view: (combobox) => {
				const { field, rest } = ComboboxView(h, combobox, {
					items,
					placeholder: "Search by title, number, branch, or paste a link…",
					emptyText,
					isUnfiltered: true,
					className: "w-full text-xs",
					renderItem: (url) =>
						Option.match(
							Arr.findFirst(visible, (candidate) => candidate.url === url),
							{ onNone: () => [url], onSome: (pr) => PullRequestItem(h, pr) },
						),
				})
				return h.div.class("contents").children(field, rest)
			},
		}),
	)
}

const REPOSITORY_IDS = {
	control: "issue-attach-repository-trigger",
	label: "issue-attach-repository-label",
	error: "issue-attach-repository-error",
}

/** The repository `Select`, shown when the org has more than one. */
const RepositoryField = (h: H, repositories: ReadonlyArray<string>, value: string | null) => {
	const state = fieldState(value !== null, false)
	const entries = Arr.map(repositories, (name) => ({
		_tag: "Item" as const,
		item: { value: name, label: name },
	}))
	return Field(h, { className: "items-stretch gap-1.5", state }).children(
		FieldLabel(h, {
			ids: REPOSITORY_IDS,
			className: typographyClass({ size: "xs", tone: "muted" }),
			state,
		}).children("Repository"),
		Select(h, {
			key: "issue-attach-repository",
			props: { id: "issue-attach-repository", value: value ?? "", entries },
			onEmit: { ChangedValue: ({ value: picked }) => IssueMessage.PickedRepository({ value: picked }) },
			view: (select) =>
				h.div.class("contents").children(
					SelectView(h, select, {
						entries,
						labelledBy: REPOSITORY_IDS.label,
						size: "sm",
						className: "w-full text-xs",
						renderValue: (picked) => [picked === "" ? "Pick a repository" : picked],
					}),
				),
		}),
	)
}

export const AttachDialog = (
	h: H,
	model: IssueModel,
	github: GithubState,
	vcsPullRequests: VcsPullRequestsResponse | null,
) => {
	const names = Arr.map(github.repositories, (repo) => repo.fullName)
	const typed = typedPullRequestUrl(model.attachDraft, github.repository)
	return FormDialog(h, {
		id: "issue-attach-pr",
		open: model.isAttachOpen,
		onClose: IssueMessage.ClosedAttachDialog(),
		title: "Attach a pull request",
		description:
			"Once it merges, Maple checks whether this error actually stopped before closing the issue.",
		onSubmit: IssueMessage.SubmittedAttach(),
		submitLabel: "Attach",
		isPending: model.isAttaching,
		isSubmitDisabled: typed === null,
		// The attach dialog closes without handing focus back to the Attach button.
		isReturningFocus: false,
		panelClassName: "space-y-3",
		fields: github.isConnected
			? [
					names.length > 1 ? RepositoryField(h, names, github.repository) : null,
					PickerField(h, model, vcsPullRequests?.pullRequests ?? [], typed),
				]
			: [PasteField(h, model.attachDraft)],
	})
}
