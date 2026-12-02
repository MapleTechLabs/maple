// Baselines: the Foldkit GitHub card's HTML per state (the card under the header, its dialogs
// included), written while it still renders. The card draws several siblings; an Effect UI view has
// one root, so the native card holds them in a `display: contents` div, and each baseline wraps them
// in the same div (intended: a framework limit, no layout change).
import { VcsRepositoryId } from "@maple/domain/http"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as FoldkitPopover from "@maple/views/ui/popover"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { branchPopoverId, GithubMessage } from "../../../../page/integrations/github"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, withDetailState } from "../detail/foldkit-model"
import {
	EMPTY_SELECTION,
	GITHUB_STATES,
	type GithubCase,
	REPO_OLD,
	SELECTION,
	statusAnswerOf,
} from "./github-states"

const gh = (message: GithubMessage) => Message.GotGithubMessage({ message })
const repoIdOf = Schema.decodeSync(VcsRepositoryId)

const messagesOf = (c: GithubCase): ReadonlyArray<Message> => [
	...(c.selection === undefined
		? []
		: [
				Message.ReceivedConnectMessage({
					provider: "github",
					status: "success",
					message: "",
					github: c.selection === "full" ? SELECTION : EMPTY_SELECTION,
				}),
			]),
	...(c.selecting === undefined
		? []
		: [gh(GithubMessage.ClickedSelectGithubInstallation({ installationId: c.selecting }))]),
	...(c.isRefreshing === true ? [gh(GithubMessage.ClickedGithubRefresh())] : []),
	...(c.saving === "ciTraces" ? [gh(GithubMessage.ToggledCiTraces())] : []),
	...(c.saving === "auditLog" ? [gh(GithubMessage.ToggledAuditLog())] : []),
	...(c.saving === "securityAlerts"
		? [gh(GithubMessage.ToggledAuditCategory({ id: "securityAlerts" }))]
		: []),
	...(c.repoDelete === undefined
		? []
		: [gh(GithubMessage.ClickedRepoDelete({ repoId: repoIdOf(REPO_OLD) }))]),
	...(c.repoDelete === "pending" ? [gh(GithubMessage.ConfirmedRepoDelete())] : []),
	...(c.branchChange === undefined
		? []
		: [
				gh(
					GithubMessage.ClickedBranch({
						repoId: repoIdOf(c.branchChange.repoId),
						branch: c.branchChange.branch,
					}),
				),
			]),
	...(c.branchChange?.isSaving === true ? [gh(GithubMessage.ConfirmedBranch())] : []),
]

/** Dialogs and the branch popover settled open, as the kit's baselines draw them. */
const settled = (model: Model, c: GithubCase): Model => ({
	...model,
	githubCard: {
		...model.githubCard,
		deleteDialog:
			c.repoDelete === undefined
				? model.githubCard.deleteDialog
				: FoldkitDialog.init("github-repo-delete", "alert-dialog", { isOpen: true }),
		branchDialog:
			c.branchChange === undefined
				? model.githubCard.branchDialog
				: FoldkitDialog.init("github-branch-change", "alert-dialog", { isOpen: true }),
		...(c.branchOpen !== undefined && {
			branchRepo: repoIdOf(c.branchOpen.repoId),
			branchQuery: c.branchOpen.query ?? "",
			branchPopover: FoldkitPopover.init(branchPopoverId(c.branchOpen.repoId), {
				align: "end",
				isOpen: true,
			}),
		}),
	},
})

export const githubFoldkitModelOf = (c: GithubCase): Model => {
	const answer = statusAnswerOf(c)
	const entered = foldkitModelOf({
		integration: "github",
		statuses: answer === undefined ? {} : { github: answer },
		...(c.grants !== undefined && { grants: c.grants }),
		after: messagesOf(c),
	})
	return settled(
		withDetailState(entered, {
			...(c.isStarting !== undefined && { isStarting: c.isStarting }),
			...(c.dialog !== undefined && { dialog: c.dialog }),
		}),
		c,
	)
}

describe("GitHub card baselines", () => {
	it.each(GITHUB_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) =>
			h.div([h.Class("contents")], cardView(h, githubFoldkitModelOf(c), "github", "UTC")),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/github-${name}.html`)
	})
})
