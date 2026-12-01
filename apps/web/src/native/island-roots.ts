// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The mounted islands by key, so a route or context change can hand a mounted page new props. */

/** What the registry needs of a mounted root: `Renderer.Root`'s `setProps`. */
export interface IslandRoot {
	readonly setProps: (props: never) => void
}

const roots = new Map<string, IslandRoot>()

/** Registers a mounted island; the returned release removes it if it is still the one registered. */
export const registerIsland = (islandKey: string, root: IslandRoot): (() => void) => {
	roots.set(islandKey, root)
	return () => {
		if (roots.get(islandKey) === root) roots.delete(islandKey)
	}
}

/** Hands the mounted island its new props; nothing happens when it is not mounted. */
export const pushIslandProps = <Props>(islandKey: string, props: Props): void => {
	const root = roots.get(islandKey)
	// SAFETY: the island key names one page, whose props Schema typed `props` at the call site.
	if (root !== undefined) (root.setProps as (props: Props) => void)(props)
}
