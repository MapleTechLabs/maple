import { Number as Num, Effect, Queue, Stream } from "effect"
import { createFlameChart, type FlameChartProps } from "./flame-chart"

// The canvas flame chart bound to an element, shared by the Foldkit Mount and the Effect UI one:
// the view publishes what each chart draws and bumps the element's revision attribute; the mounted
// chart reads the props back and reports selections and zoom.

/** The attribute whose change tells a mounted chart to pick up new props. */
export const FLAME_REVISION_ATTRIBUTE = "data-flame-revision"

/**
 * What each chart should draw, by chart id. The tree is far too large for a DOM attribute, so the
 * view leaves it here and bumps the element's revision attribute; the mounted chart reads it back.
 */
const published = new Map<string, { readonly props: FlameChartProps; readonly revision: number }>()

/** Charts mounted per id: an entry goes when its last chart does. */
const mounts = new Map<string, number>()

// One counter for every chart, so a revision never repeats and an element's attribute always
// changes when its props do, whatever was published under the id before.
let lastRevision = 0

/** Records a chart's props and returns the revision to put on its element. */
export const publishFlameProps = (id: string, props: FlameChartProps): string => {
	const current = published.get(id)
	const unchanged =
		current !== undefined &&
		current.props.root === props.root &&
		current.props.viewKey === props.viewKey &&
		current.props.search === props.search &&
		current.props.selectedId === props.selectedId &&
		current.props.resetToken === props.resetToken
	if (unchanged) return String(current.revision)
	lastRevision = Num.increment(lastRevision)
	published.set(id, { props, revision: lastRevision })
	return String(lastRevision)
}

/** The props last published for a chart, if any chart still holds the id. */
export const publishedFlameProps = (id: string): FlameChartProps | undefined => published.get(id)?.props

/** A chart mounted under `id`. */
export const retainFlameProps = (id: string): void => {
	mounts.set(id, Num.increment(mounts.get(id) ?? 0))
}

/** A chart under `id` unmounted. Its props stay until `forgetFlameProps`. */
export const releaseFlameProps = (id: string): void => {
	const left = Num.decrement(mounts.get(id) ?? 1)
	if (left > 0) mounts.set(id, left)
	else mounts.delete(id)
}

/** Drops the props of an id no chart is mounted under any more. */
export const forgetFlameProps = (id: string): void => {
	if (!mounts.has(id)) published.delete(id)
}

/** What a mounted chart reports. */
export type FlameChartReport =
	| Readonly<{ _tag: "SelectedFrame"; nodeId: string | null }>
	| Readonly<{ _tag: "ChangedZoom"; isZoomed: boolean }>

/** Builds the canvas chart inside the element and keeps it on the props published for `chartId`. */
export const flameChartStream = <A>(
	element: Element,
	chartId: string,
	/** The rows shown before it scrolls, and the kit's classes for the hover box. */
	options: Readonly<{ maxRows: number; tooltipClass: string }>,
	report: (report: FlameChartReport) => A,
): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				if (!(element instanceof HTMLElement)) return () => undefined
				const chart = createFlameChart(element, options, {
					onSelect: (nodeId) => Queue.offerUnsafe(queue, report({ _tag: "SelectedFrame", nodeId })),
					onZoomChange: (isZoomed) =>
						Queue.offerUnsafe(queue, report({ _tag: "ChangedZoom", isZoomed })),
				})
				retainFlameProps(chartId)
				const sync = (): void => {
					const props = publishedFlameProps(chartId)
					if (props !== undefined) chart.update(props)
				}
				sync()
				const observer = new MutationObserver(sync)
				observer.observe(element, {
					attributes: true,
					attributeFilter: [FLAME_REVISION_ATTRIBUTE],
				})
				return () => {
					observer.disconnect()
					chart.destroy()
					releaseFlameProps(chartId)
				}
			}),
			// A chart recreated in one patch unmounts first and mounts right after, in the same
			// turn. Forgetting a turn later leaves it the props the view has just published.
			(cleanup) =>
				Effect.sync(cleanup).pipe(
					Effect.andThen(Effect.yieldNow),
					Effect.andThen(Effect.sync(() => forgetFlameProps(chartId))),
				),
		).pipe(Effect.flatMap(() => Effect.never)),
	)
