// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Array as Arr } from "effect"

// The environment switcher (Effect UI), as `page/kit/environment-switcher`. Each page keeps its own
// sentinel for "All environments", its URL key and its default rule (the selected value).

/** The switcher's entries: "All environments" under the page's `allValue`, then each environment. */
export const environmentEntries = (
	allValue: string,
	environments: ReadonlyArray<string>,
): ReadonlyArray<SelectEntry> => [
	{ _tag: "Item", item: { value: allValue, label: "All environments" } },
	...Arr.map(environments, (name): SelectEntry => ({ _tag: "Item", item: { value: name, label: name } })),
]

/** A pick as the page's URL takes it: `allValue` leaves the URL unless `keepAllInUrl`. */
export const pickedEnvironment = (
	value: string,
	allValue: string,
	keepAllInUrl: boolean,
): string | undefined => (value === allValue && !keepAllInUrl ? undefined : value)

export type EnvironmentSwitcherOptions<M> = Readonly<{
	/** The element ids' stem, as the Foldkit page's `Select.init` id. */
	id: string
	/** What the trigger shows: the URL's environment or the page's default, not the last pick. */
	value: string
	entries: ReadonlyArray<SelectEntry>
	onPick: (value: string) => M
	/** Places the trigger and, while open, its popup parts. */
	toView: (parts: ReadonlyArray<View.Content<M>>) => View.Content<M>
	ariaLabel?: string | undefined
	className?: string | undefined
}>

/** The switcher's Select at the small size. */
export const EnvironmentSwitcher = <M>(h: Html.H<M>, options: EnvironmentSwitcherOptions<M>) =>
	Select(h, {
		props: { id: options.id, value: options.value, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			options.toView(
				SelectView(h, select, {
					entries: options.entries,
					size: "sm",
					ariaLabel: options.ariaLabel,
					className: options.className,
				}),
			),
	})
