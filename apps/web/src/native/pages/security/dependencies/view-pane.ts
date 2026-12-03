// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AdvisorySeverity } from "@maple/domain/package-advisories"
import { countLabel } from "@maple/ui/lib/format"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { type LinkTab, LinkTabStrip } from "../../../kit/LinkTabStrip"
import { ALL_REPOSITORIES, dependenciesHref, type Digest, scopeLabelOf } from "./derive"
import { DependenciesMessage as Message } from "./messages"
import type { Pane, ViewState as Model } from "./model"
import { advisoryDot } from "./view-repositories"
import { Array as Arr } from "effect"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

/** The scope switcher's element ids' stem. */
const REPOSITORY_BOX_ID = "security-dependency-repository"

// What both scopes share: the switcher that picks the scope, and the tabs between its views.

type H = Html.H<Message>

/** A switcher item: the scope's worst open severity, its name, and how many advisories are open. */
const switcherItem = (h: H, name: string, worst: AdvisorySeverity | null, open: number) =>
	HStack(h, { gap: "2", className: "w-full min-w-0" }).children(
		advisoryDot(h, worst),
		Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(name),
		Typography(h, { size: "xs", tone: "muted", numeric: true }).children(String(open)),
	)

/**
 * The scope as a searchable combobox, riskiest repositories first, so it holds as many as are
 * connected. `detail` sits beside it.
 */
export const scopeSwitcher = (
	h: H,
	model: Model,
	digest: Digest,
	detail: ReadonlyArray<View.Content<Message>>,
) => {
	const byName = new Map(
		Arr.map(digest.repositories, (repository) => [repository.fullName, repository.id] as const),
	)
	const items = [ALL_REPOSITORIES, ...Arr.map(digest.ranked, (repository) => repository.fullName)]
	const itemOf = (label: string) => {
		const repositoryId = byName.get(label)
		return repositoryId === undefined
			? switcherItem(h, label, digest.worst, digest.open)
			: switcherItem(h, label, digest.statsOf(repositoryId).worst, digest.statsOf(repositoryId).open)
	}
	return HStack(h, { gap: "3", wrap: true }).children(
		Combobox(h, {
			key: REPOSITORY_BOX_ID,
			props: {
				id: REPOSITORY_BOX_ID,
				mode: "single",
				items,
				selected: [scopeLabelOf(model)],
				highlightsSelected: true,
			},
			onEmit: (event) =>
				event._tag === "ChangedValue" ? Message.PickedScope({ label: event.value }) : undefined,
			view: (combobox) => {
				const { field, rest } = ComboboxView(h, combobox, {
					items,
					ariaLabel: "Repository",
					placeholder: `Search ${countLabel(digest.repositories.length, "repository", "repositories")}…`,
					emptyText: "No repositories match",
					size: "sm",
					className: "w-72",
					renderItem: (value) => [itemOf(value)],
				})
				return h.div.class("contents").children(field, rest)
			},
		}),
		...detail,
	)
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
	const tab = (key: Pane, label: string, count: number): LinkTab<Message> => ({
		key,
		href: dependenciesHref(scope, key),
		label,
		count,
		isCurrent: pane === key,
		isRouteActive: pane === key,
	})
	return LinkTabStrip(h, "Dependency views", [
		tab("summary", tabs.summary.label, tabs.summary.count),
		...(tabs.repositories === null ? [] : [tab("repositories", "Repositories", tabs.repositories)]),
		tab("advisories", "Advisories", tabs.advisories),
	])
}
