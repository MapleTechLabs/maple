/** The frame every Review & CI page renders in (Effect UI): the page's title, its description and the filter row. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ListToolbar } from "../../../kit/ListToolbar"

/** One page of Review & CI; the sidebar lists them under its Review & CI row. */
export type CodeReviewTab =
	| "analytics"
	| "pull-requests"
	| "ci"
	| "deployments"
	| "team"
	| "issues"
	| "settings"

const HEADERS = {
	analytics: { title: "Analytics", description: "How AI reviews of your pull requests add up." },
	"pull-requests": { title: "Pull requests", description: "Every pull request reviewed, and how it went." },
	ci: { title: "CI", description: "The CI runs behind your pull requests." },
	deployments: {
		title: "Deployments",
		description: "Deploys recorded from CI, and what each one changed.",
	},
	team: { title: "Team", description: "Who opens and reviews pull requests." },
	issues: { title: "Issues", description: "What the reviews found in your code." },
	settings: { title: "Settings", description: "Which repositories get reviewed, and how." },
} as const satisfies Record<CodeReviewTab, { readonly title: string; readonly description: string }>

/** The page's title and description, for a page that draws its own `DashboardPage` (Deployments, with its rail). */
export const codeReviewHeader = (active: CodeReviewTab) => HEADERS[active]

export const breadcrumbsOf = (tab: CodeReviewTab): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Review & CI", href: "/code-review" },
	{ label: HEADERS[tab].title },
]

export type LayoutOptions<M, R = never> = Readonly<{
	active: CodeReviewTab
	/** Header actions: the window, reload and create. */
	toolbar?: View.Content<M> | undefined
	/** Every filter of the page, on one row under the header. */
	filters?: ReadonlyArray<View.Content<M>> | undefined
	/** Above the content (the AI card notice). */
	notice?: View.Content<M> | undefined
	/** The page's own sheet or dialog, rendered after the content. */
	overlay?: View.Content<M, R> | undefined
}>

export const CodeReviewLayout = <M, R = never>(
	h: Html.H<M>,
	options: LayoutOptions<M, R>,
	content: ReadonlyArray<View.Content<M>>,
) => {
	const children = options.notice === undefined ? content : [options.notice, ...content]
	const page = DashboardPage(
		h,
		{
			...codeReviewHeader(options.active),
			actions: options.toolbar,
			gap: "lg",
			scrollClassName: "pb-8",
		},
		options.filters === undefined || options.filters.length === 0
			? children
			: [ListToolbar(h, { className: "pb-0", trailing: options.filters }), ...children],
	)
	return options.overlay === undefined ? page : h.div.class("contents").children(page, options.overlay)
}
