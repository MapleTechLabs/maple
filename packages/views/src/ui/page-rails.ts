import { Option, Array as Arr } from "effect"
import type { Html } from "foldkit/html"

// The filter and right sidebars below `lg`: each renders as a sheet, not an
// inline rail, and puts a trigger in the top bar while one is mounted. The page always renders the
// inline rails (`page/kit/dashboard-page.ts`); the shell lifts them out of the body here. An Effect UI
// page draws its own sheet and marks its island element instead (`NATIVE_FILTER_RAIL_ATTRIBUTE`).

type VNode = NonNullable<Html>
type Child = VNode | string

const slotOf = (node: Child): string | undefined =>
	typeof node === "string" ? undefined : node.data?.attrs?.["data-slot"]?.toString()

/**
 * The rails' children, already built in the page's boundary, so their Messages stay the page's.
 * `isNative`: an Effect UI page (an island) draws the rail's sheet itself, so there are no children
 * to lift; the shell keeps the trigger and which sheet is open.
 */
export type LiftedRail = Readonly<{
	children: ReadonlyArray<Html>
	label: Option.Option<string>
	isNative: boolean
}>

/**
 * The island element's markers for an Effect UI page's rails below `lg`: the filter rail's label
 * (empty for the default "Filters") and the context rail.
 */
export const NATIVE_FILTER_RAIL_ATTRIBUTE = "data-native-filter-rail"
export const NATIVE_RIGHT_RAIL_ATTRIBUTE = "data-native-right-rail"

/** The filter sheet's title: the rail's label (a settings nav), else "Filters". */
export const filterRailTitle = (label: Option.Option<string>): string =>
	Option.getOrElse(label, () => "Filters")

/** The filter sheet's sr-only description. */
export const filterRailDescription = (label: Option.Option<string>): string =>
	Option.match(label, {
		onNone: () => "Filter options for this page.",
		onSome: (name) => `${name} navigation.`,
	})

/** The context sheet's title and sr-only description. TODO(lg): `RightSidebar`'s `title` prop. */
export const RIGHT_RAIL_TITLE = "Details"
export const RIGHT_RAIL_DESCRIPTION = "Context for this page."

export type SplitPage = Readonly<{
	body: Html
	maybeFilters: Option.Option<LiftedRail>
	maybeRight: Option.Option<LiftedRail>
}>

const railOf = (children: ReadonlyArray<Child>, slot: string): Option.Option<LiftedRail> =>
	Option.map(
		Arr.findFirst(children, (child) => slotOf(child) === slot),
		(rail) =>
			typeof rail === "string"
				? { children: [], label: Option.none(), isNative: false }
				: {
						children: Arr.filter(rail.children ?? [], isNode),
						label: Option.fromNullishOr(rail.data?.attrs?.["data-rail-label"]?.toString()),
						isNative: false,
					},
	)

const isNode = (child: Child): child is VNode => typeof child !== "string"

type Lifted = SplitPage & Readonly<{ body: VNode }>

/** An island's markers: its rails are drawn by the page, so the body stays as it is. */
const nativeRailsOf = (node: VNode): Option.Option<Lifted> => {
	const attrs = node.data?.attrs
	const filterLabel = attrs?.[NATIVE_FILTER_RAIL_ATTRIBUTE]
	const hasRight = attrs?.[NATIVE_RIGHT_RAIL_ATTRIBUTE] !== undefined
	if (filterLabel === undefined && !hasRight) return Option.none()
	const native = (label: Option.Option<string>): LiftedRail => ({ children: [], label, isNative: true })
	return Option.some({
		body: node,
		maybeFilters:
			filterLabel === undefined
				? Option.none()
				: Option.some(native(Option.liftPredicate(filterLabel.toString(), (text) => text !== ""))),
		maybeRight: hasRight ? Option.some(native(Option.none())) : Option.none(),
	})
}

/** Depth-first down to `page-body` (a page may wrap it), rebuilding only the path to it. */
const liftFrom = (node: VNode, depth: number): Option.Option<Lifted> => {
	const native = nativeRailsOf(node)
	if (Option.isSome(native)) return native
	const children = node.children ?? []
	if (slotOf(node) === "page-body") {
		const isRail = (child: Child) => {
			const slot = slotOf(child)
			return slot === "page-filter-sidebar" || slot === "page-right-sidebar"
		}
		return Option.some({
			body: { ...node, children: Arr.filter(children, (child) => !isRail(child)) },
			maybeFilters: railOf(children, "page-filter-sidebar"),
			maybeRight: railOf(children, "page-right-sidebar"),
		})
	}
	if (depth === 0) return Option.none()
	return Option.firstSomeOf(
		Arr.map(children, (child, index) =>
			typeof child === "string"
				? Option.none()
				: Option.map(liftFrom(child, depth - 1), (split) => ({
						...split,
						body: {
							...node,
							children: Arr.map(children, (other, at) => (at === index ? split.body : other)),
						},
					})),
		),
	)
}

const NO_RAILS = { maybeFilters: Option.none(), maybeRight: Option.none() } as const

/** Takes the page's rails out of its body; a page without `page-body` is returned as it is. */
export const splitPageRails = (page: Html): SplitPage =>
	page === null
		? { body: page, ...NO_RAILS }
		: Option.getOrElse(liftFrom(page, 4), () => ({ body: page, ...NO_RAILS }))
