/**
 * A lab entry: `/lab/<path>` boots `start` on the page instead of the app (`boot.ts`). Native labs
 * build it with `nativeLab` / `nativeShellLab`.
 */
export interface LabEntry {
	readonly title: string
	readonly start: (container: HTMLElement) => void
}
