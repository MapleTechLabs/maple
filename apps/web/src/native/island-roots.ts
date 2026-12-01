// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The mounted islands by key, so a route or context change can hand a mounted page new props. */

/** What the registry needs of a mounted root: `Renderer.Root`'s `setProps`. */
export interface IslandRoot {
	readonly setProps: (props: never) => void
}

const roots = new Map<string, IslandRoot>()
/** A push made while the island was still mounting: the root takes it when it registers. */
const pending = new Map<string, (root: IslandRoot) => void>()

/** Hands `props` to `root`; built where the props are still typed. */
const handTo =
	<Props>(props: Props) =>
	(root: IslandRoot): void =>
		// SAFETY: the island key names one page, whose props Schema typed `props` where it was pushed.
		(root.setProps as (props: Props) => void)(props)

/** A mount starts from the props it was drawn with: an older pending push no longer applies. */
export const beginIsland = (islandKey: string): void => {
	pending.delete(islandKey)
}

/** Registers a mounted island; the returned release removes it if it is still the one registered. */
export const registerIsland = (islandKey: string, root: IslandRoot): (() => void) => {
	roots.set(islandKey, root)
	const push = pending.get(islandKey)
	if (push !== undefined) {
		push(root)
		pending.delete(islandKey)
	}
	return () => {
		if (roots.get(islandKey) === root) roots.delete(islandKey)
	}
}

/** Hands the island its new props: now when it is mounted, else when its mount registers. */
export const pushIslandProps = <Props>(islandKey: string, props: Props): void => {
	const root = roots.get(islandKey)
	if (root === undefined) pending.set(islandKey, handTo(props))
	else handTo(props)(root)
}
