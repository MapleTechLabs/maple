// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Code Review filters (Effect UI): repository and author or workflow selects, the window and Reload. */
import type { GithubIntegrationStatus } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Select, type SelectEntry, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { Number as Num, Array as Arr } from "effect"
import type { PresetValue } from "../../../kit/time-controls"
import { TimeControls } from "../../../kit/TimeControls"
import { TimeRangePicker, type TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { AuthorLabel, type WindowSearch } from "./links"

export const ALL = "all"

/** A year, which the CI tab's `ci_runs` keeps too. */
const MAX_RANGE_SECONDS = Num.multiply(Num.multiply(Num.multiply(365, 24), 60), 60)

/** The repositories the select lists: the installation's, or only those with reviews on. */
export const repositoriesOf = (status: GithubIntegrationStatus | null, reviewedOnly: boolean) =>
	status === null
		? []
		: reviewedOnly
			? Arr.filter(status.repositories, (repo) => repo.prReviewEnabled)
			: status.repositories

export type FiltersOptions<M> = Readonly<{
	/** The id stem the Foldkit tab gave its selects and picker (`code-review-analytics`). */
	id: string
	search: WindowSearch & Readonly<{ repo?: string | undefined }>
	githubStatus: GithubIntegrationStatus | null
	/** Lists only repositories with reviews on: Analytics, Pull requests and Issues; not CI. */
	reviewedOnly: boolean
	/** Authors or workflows; a value from the URL that is not listed leads the list. */
	kind: "author" | "workflow"
	options: ReadonlyArray<string>
	selected: string | undefined
	defaultPreset: PresetValue
	presets: ReadonlyArray<string>
	/** The resolved window, shown for an absolute range and opened on by the custom tab. */
	window: Readonly<{ startTime: string; endTime: string }> | null
	isReloading: boolean
	/** True while the tab's failure card shows, so its Try again is the only retry. */
	isFailed?: boolean | undefined
	onPickRepository: (value: string) => M
	onPickOption: (value: string) => M
	onPickWindow: (patch: TimeSearchPatch) => M
	onRejectWindow: (maxRangeSeconds: number) => M
	onResetWindow: M
	onReload: M
}>

export const item = (value: string, label: string): SelectEntry => ({ _tag: "Item", item: { value, label } })

/** A filter row select; one width on every tab unless `className` says. */
export const FilterSelect = <M>(
	h: Html.H<M>,
	options: Readonly<{
		id: string
		value: string
		entries: ReadonlyArray<SelectEntry>
		ariaLabel: string
		onPick: (value: string) => M
		renderItem?: ((option: SelectOption) => View.Children<M, never>) | undefined
		className?: string | undefined
	}>,
) =>
	Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: options.entries,
					size: "sm",
					ariaLabel: options.ariaLabel,
					// One width on every tab, so switching between authors and workflows moves nothing.
					className: options.className ?? "w-48 min-w-0",
					renderItem: options.renderItem,
				}),
			),
	})

/** The header keeps the window and reload; repository and author or workflow join the tab's filter row. */
export const CodeReviewFilters = <M>(h: Html.H<M>, options: FiltersOptions<M>) => {
	const repositories = repositoriesOf(options.githubStatus, options.reviewedOnly)
	const listed =
		options.selected !== undefined && !options.options.includes(options.selected)
			? [options.selected, ...options.options]
			: options.options
	const isAuthor = options.kind === "author"
	const { search } = options
	const preset = search.timePreset ?? (search.startTime === undefined ? options.defaultPreset : undefined)
	return {
		filters: [
			FilterSelect(h, {
				id: `${options.id}-repository`,
				value: search.repo ?? ALL,
				entries: [
					item(ALL, "All repositories"),
					...Arr.map(repositories, (repo) => item(repo.id, repo.fullName)),
				],
				ariaLabel: "Repository",
				onPick: options.onPickRepository,
			}),
			FilterSelect(h, {
				id: `${options.id}-option`,
				value: options.selected ?? ALL,
				entries: [
					item(ALL, isAuthor ? "All authors" : "All workflows"),
					...Arr.map(listed, (value) => item(value, value)),
				],
				ariaLabel: isAuthor ? "Author" : "Workflow",
				onPick: options.onPickOption,
				renderItem: (option) =>
					!isAuthor || option.value === ALL ? [option.label] : [AuthorLabel(h, option.value)],
			}),
		],
		actions: TimeControls(h, {
			search,
			defaultPreset: options.defaultPreset,
			window: options.window,
			onReset: options.onResetWindow,
			onReload: options.onReload,
			isReloading: options.isReloading,
			isReloadHidden: options.isFailed,
			trigger: (label) =>
				TimeRangePicker(h, {
					props: {
						id: `${options.id}-time-range`,
						label,
						selectedPreset: preset,
						presets: [...options.presets],
						maxRangeSeconds: MAX_RANGE_SECONDS,
						startTime: options.window?.startTime,
						endTime: options.window?.endTime,
					},
					onEmit: {
						PickedRange: ({ patch }) => options.onPickWindow(patch),
						RejectedRange: ({ maxRangeSeconds }) => options.onRejectWindow(maxRangeSeconds),
					},
				}),
		}),
	}
}
