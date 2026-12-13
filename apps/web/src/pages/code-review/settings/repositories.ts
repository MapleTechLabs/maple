// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's repository list (Effect UI): search, review filter, a switch and Configure per row. */
import { DividedList } from "@maple/views/kit/Rule"
import type { GithubRepoSummary } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { RevealIcon } from "@maple/views/kit/RevealIcon"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { type RepositoryFilter, SEARCH_THRESHOLD, visibleRepositories } from "../model/kit/repository-filter"
import { denialReason } from "../../../kit/session-grants"
import { AppRoute, hrefOf } from "../../../route"

export const RepoFilter = Schema.Literals(["all", "reviewed", "off"])

/** The list's own state: the search, the review filter and the rows pinned first on mount. */
export const RepoListState = Schema.Struct({
	search: Schema.String,
	filter: RepoFilter,
	/** Reviewed repositories lead, ranked once so a row does not jump away when toggled. */
	pinned: Schema.NullOr(Schema.Array(Schema.String)),
})
export type RepoListState = typeof RepoListState.Type

export const initRepoList = (): RepoListState => ({ search: "", filter: "all", pinned: null })

/** Pins the reviewed repositories the first time the list has rows. */
export const pinOnce = (
	state: RepoListState,
	repositories: ReadonlyArray<GithubRepoSummary>,
): RepoListState =>
	state.pinned === null
		? {
				...state,
				pinned: Arr.map(
					Arr.filter(repositories, (repo) => repo.prReviewEnabled),
					(repo) => repo.id,
				),
			}
		: state

const FILTER_LABELS = {
	all: "All",
	reviewed: "Reviewed",
	off: "Not reviewed",
} satisfies Record<RepositoryFilter, string>

export type RepoListOptions<M> = Readonly<{
	repositories: ReadonlyArray<GithubRepoSummary>
	state: RepoListState
	canEdit: boolean
	busy: ReadonlyArray<string>
	/** The row's switch (optimistic); counts and the filter read the server's value. */
	isEnabled: (repo: GithubRepoSummary) => boolean
	onSearch: (value: string) => M
	onFilter: (filter: RepositoryFilter) => M
	onShowAll: M
	onToggle: (repo: GithubRepoSummary) => M
	onConfigure: (repo: GithubRepoSummary) => M
}>

/** The list header's way to the GitHub App's repository access. */
export const ManageAccessLink = <M>(h: Html.H<M>) =>
	TextLink(h, {
		href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })),
		tone: "foreground",
		className:
			"underline decoration-muted-foreground/40 hover:decoration-foreground active:decoration-foreground",
	}).children("Manage GitHub access", Icon(h, "ArrowRightIcon", { size: 12, className: "shrink-0" }))

/** The owner recedes so the part that differs between rows, the repository name, carries it. */
const RepositoryName = <M>(h: Html.H<M>, fullName: string) => {
	const cut = Option.match(Str.indexOf("/")(fullName), {
		onNone: () => 0,
		onSome: (slash) => Num.increment(slash),
	})
	return Typography(h, { truncate: true }).children(
		Typography(h, { tone: "muted", weight: "normal" }).children(Str.slice(0, cut)(fullName)),
		Str.slice(cut)(fullName),
	)
}

const RepositoryRow = <M>(h: Html.H<M>, repo: GithubRepoSummary, options: RepoListOptions<M>) => {
	const id = `code-review-repo-${repo.id}`
	const isEnabled = options.isEnabled(repo)
	const parts = SwitchControl(h, {
		id: `${id}-switch`,
		inputId: id,
		isChecked: isEnabled,
		isDisabled: !options.canEdit,
		ariaLabel: `Review pull requests on ${repo.fullName}`,
		// Ignored while a change is in flight, rather than disabled, which would drop focus.
		onToggle: options.busy.includes(repo.id) ? undefined : options.onToggle(repo),
	})
	return HStack(h, { gap: "3", align: "center", as: "li", className: "px-5 py-2.5" })
		.key(repo.id)
		.children(
			Icon(h, "GithubIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
			HStack(h, { gap: "2", align: "center", shrink: true, grow: true }).children(
				TextLink(h, {
					href: repo.htmlUrl,
					tone: "inherit",
					weight: "medium",
					size: "sm",
					className: "group min-w-0",
				})
					.attrs({ rel: "noreferrer", target: "_blank" })
					.children(
						RepositoryName(h, repo.fullName),
						RevealIcon(h, "ExternalLinkIcon", { size: 12 }),
					),
				// Below sm the name needs the room more than the badge does; screen readers still hear it.
				repo.isPrivate &&
					Badge(h, {
						variant: "outline",
						size: "sm",
						className: "shrink-0 max-sm:sr-only",
					}).children("Private"),
			),
			// The week's pull requests, so the busiest repositories stand out; none says nothing.
			repo.pullRequestsOpened7d > 0 &&
				Typography(h, {
					size: "xs",
					tone: "muted",
					className: "shrink-0 tabular-nums max-sm:hidden",
				}).children(`${countLabel(repo.pullRequestsOpened7d, "PR")} this week`),
			Button(h, { size: "sm", variant: "ghost-muted", className: "shrink-0", isDisabled: !isEnabled }, [
				Icon(h, "GearIcon"),
				// Icon-only below sm, so a phone row still shows the repository's name.
				h.span.class("max-sm:hidden").children("Configure"),
			])
				.attrs({
					"aria-label": `Configure ${repo.fullName}`,
					title: isEnabled
						? "Repository overrides"
						: "Turn reviews on to configure this repository",
				})
				.on("click", options.onConfigure(repo)),
			options.canEdit
				? parts
				: LockedControl(
						h,
						denialReason("code_review:configure"),
						HStack(h, { as: "span", align: "center" }).children(parts),
					),
		)
}

/** About as many rows as the list's max height shows before it scrolls. */
const FOLD_ROWS = 11

export const RepositoryList = <M>(h: Html.H<M>, options: RepoListOptions<M>) => {
	const { repositories, state } = options
	const enabled = Arr.filter(repositories, (repo) => repo.prReviewEnabled).length
	const counts = {
		all: repositories.length,
		reviewed: enabled,
		off: Num.subtract(repositories.length, enabled),
	}
	const showToolbar = repositories.length > SEARCH_THRESHOLD
	const visible = visibleRepositories(repositories, {
		search: state.search,
		filter: state.filter,
		pinned: new Set(state.pinned ?? []),
	})
	const isSearching = showToolbar && Str.trim(state.search).length > 0
	return Panel(h).children(
		PanelHeader(h, {
			className: "px-5 py-3 text-xs text-muted-foreground",
			action: ManageAccessLink(h),
			content: h.span.children(
				String(enabled),
				" of ",
				String(repositories.length),
				" ",
				pluralize(repositories.length, "repository", "repositories"),
				" reviewed",
			),
		}),
		showToolbar &&
			HStack(h, { gap: "3", align: "center", wrap: true, className: "border-b px-5 py-3" }).children(
				SearchInput(h, {
					id: "code-review-repo-search",
					size: "sm",
					className: "min-w-48 flex-1",
					placeholder: "Search repositories…",
					ariaLabel: "Search repositories",
					value: state.search,
					onInput: options.onSearch,
					onClear: options.onSearch(""),
				}),
				// Scrolls on a phone instead of spilling out of the card; the padding keeps the
				// segments' 44px touch targets and focus rings inside the scroll box.
				h.div.class("-my-1.5 max-w-full overflow-x-auto py-1.5 [scrollbar-width:thin]").children(
					SegmentedSelect<RepositoryFilter, M>(h, {
						size: "sm",
						ariaLabel: "Review status",
						value: state.filter,
						onChange: options.onFilter,
						options: Arr.map(["all", "reviewed", "off"] as const, (value) => ({
							value,
							label: `${FILTER_LABELS[value]} · ${counts[value]}`,
						})),
					}),
				),
			),
		visible.length === 0
			? VStack(h, {
					gap: "2",
					align: "center",
					className: "px-5 py-10 text-center text-sm text-muted-foreground",
				}).children(
					h.p.children(
						isSearching
							? `No repositories match "${Str.trim(state.search)}"`
							: state.filter === "reviewed"
								? "No repositories are reviewed yet"
								: "Every repository is reviewed",
					),
					Button(h, { size: "sm", variant: "ghost" }, ["Show all repositories"]).on(
						"click",
						options.onShowAll,
					),
				)
			: DividedList(h, {
					as: "ul",
					bordered: false,
					className: cn(
						"max-h-[min(36rem,65vh)] overflow-y-auto",
						// A long list fades at the fold; the padding clears the last row once scrolled to it.
						visible.length > FOLD_ROWS &&
							"pb-6 [mask-image:linear-gradient(to_bottom,black_calc(100%-1.5rem),transparent)]",
					),
				}).children(Arr.map(visible, (repo) => RepositoryRow(h, repo, options))),
		visible.length > 0 &&
			visible.length < repositories.length &&
			h.div
				.class("border-t px-5 py-2 text-xs text-muted-foreground")
				.children("Showing ", String(visible.length), " of ", String(repositories.length)),
	)
}
