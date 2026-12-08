// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { PresenceState, TelemetrySignalKind } from "@maple/views/data/signal-presence"
import { LinkButton } from "@maple/views/kit/Button"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Icon } from "@maple/views/kit/Icon"
import { EmptyActions, SignalEmptyState as SharedSignalEmptyState } from "@maple/views/kit/SignalEmptyState"
import { type DocsPage, docsUrl } from "./docs"
import type { FrameworkId } from "./sdk-snippets"
import { SIGNAL_SETUP, type SignalSetup } from "./signal-empty-state"

// The shared signal empty state with the dashboard's on-ramp (Effect UI), as
// `page/kit/signal-empty-state`: the ingestion settings and a setup guide.

export type DashboardSignalEmptyStateOptions<M, R = never> = Readonly<{
	signal: TelemetrySignalKind
	presence: PresenceState
	nowMs: number
	/** The page's zone, for the last-seen time's card. */
	timeZone: string
	noun?: string | undefined
	/** The setup button's label in place of the signal's. */
	action?: string | undefined
	/** The page's own sentence in place of the signal's, and its guide. */
	purpose?: string | undefined
	guideDocs?: DocsPage | undefined
	/** The setup guide the absent state links in place of the signal's. */
	setupDocs?: DocsPage | undefined
	/** Preselect a framework on `/settings/ingestion` when following the setup button. */
	setupFramework?: FrameworkId | undefined
	/** Preselect a setup tab (`install` | `instrument` | `agent`) on `/settings/ingestion`. */
	setupTab?: "install" | "instrument" | "agent" | undefined
	isFiltered?: boolean | undefined
	/** The message the "Clear filters" button sends. */
	onClearFilters?: M | undefined
	onWidenRange?: M | undefined
	/** Page detail under the description; `null` renders nothing. */
	detail?: View.Content<M> | null | undefined
	className?: string | undefined
	/** The page's `SetupPrompt`: the never-sent state leads with Copy setup prompt, ahead of the setup link. */
	prompt?: View.Content<M, R> | undefined
}>

const ingestionHref = (
	framework: FrameworkId | undefined,
	setupTab: "install" | "instrument" | "agent" | undefined,
): string => {
	const params = new URLSearchParams()
	if (framework !== undefined) params.set("framework", framework)
	if (setupTab !== undefined) params.set("setupTab", setupTab)
	const query = params.toString()
	return query === "" ? "/settings/ingestion" : `/settings/ingestion?${query}`
}

export const SignalEmptyState = <M, R = never>(
	h: Html.H<M>,
	options: DashboardSignalEmptyStateOptions<M, R>,
) => {
	const setup: SignalSetup = SIGNAL_SETUP[options.signal]
	const href = ingestionHref(
		options.setupFramework ?? setup.setupFramework,
		options.setupTab ?? setup.setupTab,
	)
	const { prompt } = options
	return SharedSignalEmptyState(h, {
		...options,
		onramp: {
			source: [setup.source],
			content: [
				...(prompt === undefined ? [] : [prompt]),
				EmptyActions(h).children(
					// With the prompt above it, setting up by hand is the second way in.
					LinkButton(
						h,
						{
							size: "sm",
							className: "gap-2",
							href,
							...(prompt !== undefined && { variant: "outline" as const }),
						},
						[Icon(h, "ConnectionIcon"), options.action ?? setup.action],
					),
					DocsLink(h, docsUrl(options.setupDocs ?? setup.setupDocs), "Setup guide"),
				),
			],
		},
		guide: DocsLink(h, docsUrl(options.guideDocs ?? setup.guideDocs)),
	})
}

/** A docs page's link (Effect UI), as `page/kit/signal-empty-state`'s `docsLink`. */
export const PageDocsLink = <M>(h: Html.H<M>, page: DocsPage, label = "Read the docs") =>
	DocsLink(h, docsUrl(page), label)
