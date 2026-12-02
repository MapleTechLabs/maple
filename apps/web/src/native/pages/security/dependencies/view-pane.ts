// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AdvisorySeverity } from "@maple/domain/package-advisories"
import { countLabel } from "@maple/ui/lib/format"
import { view as comboboxView } from "@maple/views/ui/combobox-view"
import { linkTabStrip, type LinkTab } from "../../kit/underline-tabs"
import { ALL_REPOSITORIES, dependenciesHref, type Digest } from "./derive"
import { Message, type Model, type Pane } from "./model"
import { advisoryDot } from "./view-repositories"
import { Array as Arr } from "effect"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// What both scopes share: the switcher that picks the scope, and the tabs between its views.

type H = Html.H<Message>

/** A switcher item: the scope's worst open severity, its name, and how many advisories are open. */
const switcherItem = (h: H, name: string, worst: AdvisorySeverity | null, open: number) =>
	HStack(h, { gap: "2", className: "w-full min-w-0" }).children(advisoryDot(h, worst), Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(name), Typography(h, { size: "xs", tone: "muted", numeric: true }).children(String(open)))

/**
 * The scope as a searchable combobox, riskiest repositories first, so it holds as many as are
 * connected. `detail` sits beside it.
 */
export const scopeSwitcher = (h: H, model: Model, digest: Digest, detail: ReadonlyArray<View.Content<Message>>) => {
	const byName = new Map(
		Arr.map(digest.repositories, (repository) => [repository.fullName, repository.id] as const),
	)
	const itemOf = (label: string) => {
		const repositoryId = byName.get(label)
		return repositoryId === undefined
			? switcherItem(h, label, digest.worst, digest.open)
			: switcherItem(h, label, digest.statsOf(repositoryId).worst, digest.statsOf(repositoryId).open)
	}
	return HStack(h, { gap: "3", wrap: true }).children(h.submodel({
			slotId: model.repositoryBox.id,
			model: model.repositoryBox,
			view: comboboxView,
			toParentMessage: (message) => Message.GotRepositoryBoxMessage({ message }),
			viewInputs: {
				items: [ALL_REPOSITORIES, ...Arr.map(digest.ranked, (repository) => repository.fullName)],
				ariaLabel: "Repository",
				placeholder: `Search ${countLabel(digest.repositories.length, "repository", "repositories")}…`,
				emptyText: "No repositories match",
				size: "sm",
				highlightsSelected: true,
				className: "w-72",
				renderItem: (value) => [itemOf(value)],
				toView: ({ field, rest }) => h.div.class("contents").children(field, rest),
			},
		})
// EUI-TODO: h.submodel: the child becomes an Effect UI component, mounted with its props and onEmit
, detail)
}

/** The scope's tabs; the repositories table is every repository's alone, so a scope passes null. */
export const paneTabs = (
	h: H,
	scope: string | null,
	pane: Pane,
	tabs: Readonly<{
		summary: Readonly<{ label: string; count: number }>
		repositories: number | null
		advisories: number
	}>,
) => {
	const tab = (key: Pane, label: string, count: number): LinkTab => ({
		key,
		href: dependenciesHref(scope, key),
		label,
		count,
		isCurrent: pane === key,
		isRouteActive: pane === key,
	})
	return linkTabStrip(h, "Dependency views", [
		tab("summary", tabs.summary.label, tabs.summary.count),
		...(tabs.repositories === null ? [] : [tab("repositories", "Repositories", tabs.repositories)]),
		tab("advisories", "Advisories", tabs.advisories),
	])
// EUI-TODO: no Effect UI kit port of `linkTabStrip` (page/kit/underline-tabs) yet: port it to the kit first

}
