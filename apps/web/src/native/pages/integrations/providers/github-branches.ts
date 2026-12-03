// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A repository's tracked branch picker (one popover open at a time) and the card's two
 * confirmations, as `page/integrations/view-github-repos`.
 */
import type { Html } from "@effect/ui/html"
import type { GithubIntegrationStatus, GithubRepoSummary } from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { Popover, PopoverEvents, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { GithubCardMessage as Msg, type GithubCardModel, repoOf, trackedBranchOf } from "./github-model"

type H = Html.H<Msg>

export const branchPopoverId = (repoId: string) => `github-branch-${repoId}`

const BranchContent = (h: H, model: GithubCardModel, repo: GithubRepoSummary) => {
	const query = model.branchRepo === repo.id ? model.branchQuery : ""
	const tracked = trackedBranchOf(model, repo)
	const filtered =
		query === ""
			? repo.branches
			: Arr.filter(repo.branches, (branch) =>
					Str.includes(Str.toLowerCase(query))(Str.toLowerCase(branch.name)),
				)
	return [
		h.div
			.class("border-b px-3 py-2.5")
			.children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "p" }).children(
					"Tracked branch",
				),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-0.5" }).children(
					"Maple syncs commits from the one branch you track. Changing it re-syncs this repo's commits from the new branch.",
				),
			),
		repo.branches.length > 8 &&
			h.div.class("border-b p-2").children(
				SearchInput(h, {
					id: `${branchPopoverId(repo.id)}-search`,
					value: query,
					placeholder: "Search branches…",
					onInput: (value) => Msg.ChangedBranchQuery({ value }),
					onClear: Msg.ChangedBranchQuery({ value: "" }),
				}),
			),
		h.div.class("max-h-56 overflow-y-auto p-1").children(
			...(filtered.length === 0
				? [
						Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "px-2 py-1.5",
						}).children("No matches"),
					]
				: Arr.map(filtered, (branch) =>
						ListRow(h, {
							as: "button",
							density: "compact",
							className: "cursor-pointer gap-2 rounded-md px-2",
							leading: Icon(h, "CheckIcon", {
								size: 14,
								className: branch.name === tracked ? "text-foreground" : "text-transparent",
							}),
							title: branch.name,
							...(branch.isDefault && {
								trailing: Badge(h, { variant: "outline", size: "sm" }).children("default"),
							}),
						}).on("click", Msg.ClickedBranch({ repoId: repo.id, branch: branch.name })),
					)),
		),
	]
}

/** The row's `branch <name>` button and its popover; nothing for a repository with no branches. */
export const BranchSelector = (h: H, model: GithubCardModel, repo: GithubRepoSummary) => {
	if (repo.branches.length === 0) return null
	const id = branchPopoverId(repo.id)
	const open = model.branchRepo === repo.id
	const saving = Arr.some(model.savingBranches, (entry) => entry.repoId === repo.id)
	return Popover(h, {
		key: id,
		props: { id, open, align: "end" },
		onEmit: (event) =>
			PopoverEvents.match(event, {
				RequestedOpen: () => Msg.ChangedBranchOpen({ repoId: repo.id, open: true }),
				RequestedClose: () => Msg.ChangedBranchOpen({ repoId: repo.id, open: false }),
			}),
		view: (popover) =>
			h.div.class("contents").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover
						.trigger(
							Button(
								h,
								{
									size: "sm",
									variant: "outline",
									className: "h-7 shrink-0 gap-1.5 px-2.5",
									weight: "normal",
									isLoading: saving,
									slot: "popover-trigger",
								},
								[
									Typography(h, { tone: "muted" }).children("branch"),
									h.span
										.class("max-w-[10rem] truncate font-medium")
										.children(trackedBranchOf(model, repo) ?? EMPTY_VALUE),
									Icon(h, "ChevronDownIcon", { className: "text-muted-foreground" }),
								],
							),
						)
						.attr("data-pressed", open ? "" : undefined),
					PopoverPortal(h, popover, { className: "w-72 p-0" }).children(
						...BranchContent(h, model, repo),
					),
				),
			),
	})
}

/** The repository-delete and branch-change confirmations. */
export const RepoDialogs = (h: H, model: GithubCardModel, status: GithubIntegrationStatus | null) => {
	const repoName = (repoId: string | null | undefined) => repoOf(status, repoId ?? null)?.fullName ?? ""
	const pending = model.pendingBranch
	const strong = (text: string) => Typography(h, { tone: "foreground", weight: "medium" }).children(text)
	return [
		ConfirmDialog(h, {
			id: "github-repo-delete",
			open: model.isDeleteOpen,
			onClose: Msg.ClosedRepoDelete(),
			title: "Delete repository from Maple?",
			description: [
				"This permanently removes",
				" ",
				strong(repoName(model.repoToDelete)),
				" and all of its synced commits from Maple. This cannot be undone. If you re-enable access in GitHub later, the repository will be re-synced from scratch.",
			],
			confirmLabel: "Delete repository",
			isPending: model.deletingRepo !== null,
			onConfirm: Msg.ConfirmedRepoDelete(),
		}),
		ConfirmDialog(h, {
			id: "github-branch-change",
			open: model.isBranchDialogOpen,
			onClose: Msg.ClosedBranchDialog(),
			title: "Change tracked branch?",
			description: [
				"This switches ",
				strong(repoName(pending?.repoId)),
				" to track ",
				strong(pending?.branch ?? ""),
				". Maple deletes this repo's currently synced commits and re-syncs the last 90 days from",
				" ",
				strong(pending?.branch ?? ""),
				".",
			],
			confirmLabel: "Track branch",
			tone: "default",
			hasIcon: false,
			isPending:
				pending !== null &&
				Arr.some(model.savingBranches, (entry) => entry.repoId === pending.repoId),
			onConfirm: Msg.ConfirmedBranch(),
		}),
	]
}
