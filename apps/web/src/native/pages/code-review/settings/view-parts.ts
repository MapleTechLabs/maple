// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's loading states, review model row and its not-connected line (Effect UI). */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { SkeletonSlowNoteBelow } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { AppRoute, hrefOf } from "../../../../route"
import { Bar, Line, META_WIDTHS, pick, rows } from "../kit/Skeletons"

/** The repository list before the status answers: its header and five rows of bars. */
export const RepositoryListSkeleton = <M>(h: Html.H<M>, access: View.Content<M>, isNested = false) => {
	const list = Panel(h).children(
		PanelHeader(h, {
			className: "px-5 py-3 text-xs text-muted-foreground",
			action: access,
			content: Line(h, "h-4", "h-2.5 w-40"),
		}),
		DividedList(h, { as: "ul", bordered: false })
			.attrs({ "aria-busy": "true", "aria-label": "Loading repositories" })
			.children(
				rows(5, (index) =>
					HStack(h, { gap: "3", align: "center", as: "li", className: "px-5 py-2.5" }).children(
						Bar(h, "size-4 shrink-0 rounded-full"),
						h.span.class("min-w-0 flex-1").children(Bar(h, cn("h-3", pick(META_WIDTHS, index)))),
						Bar(h, "h-7 w-20 shrink-0 rounded-md"),
						Bar(h, "h-5 w-9 shrink-0 rounded-full"),
					),
				),
			),
	)
	return isNested ? list : h.div.class("relative").children(list, SkeletonSlowNoteBelow(h))
}

/** A loading block with the slow-load note in the gap under it. */
export const WithSlowNote = <M>(h: Html.H<M>, label: string, block: View.Content<M>) =>
	h.div
		.class("relative")
		.attrs({ "aria-busy": "true", "aria-label": label })
		.children(block, SkeletonSlowNoteBelow(h))

/** The Review model row around its control: the select, or a bar while settings load. */
export const ModelRow = <M>(h: Html.H<M>, control: View.Content<M>) =>
	SettingRow(h, {
		ids: {
			control: "code-review-model-control",
			label: "code-review-model-label",
			description: "code-review-model-description",
		},
		framed: true,
		filled: true,
		className: "bg-card px-5 py-4",
		label: "Review model",
		description: "Runs pull request reviews and replies.",
		control: [control],
	})

export const NotConnected = <M>(h: Html.H<M>, isConnected: boolean) =>
	EmptyMessage(h, {
		dashed: true,
		className: "flex flex-col items-start gap-3 px-5 py-6 text-left",
	}).children(
		HStack(h, { gap: "2", align: "center", className: "text-sm font-medium text-foreground" }).children(
			Icon(h, "GithubIcon", { size: 16 }),
			isConnected ? "No repositories yet" : "Connect GitHub to review pull requests",
		),
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
			isConnected
				? "Grant the Maple GitHub App access to a repository, and it appears here."
				: "Maple reviews pull requests through its GitHub App. Install it on the repositories you want reviewed.",
		),
		LinkButton(
			h,
			{
				variant: "outline",
				size: "sm",
				href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })),
			},
			[isConnected ? "Manage GitHub access" : "Connect GitHub"],
		),
	)
