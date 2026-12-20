import { install, type Target } from "./loader.ts"
import type { CaptureOptions } from "./runtime.ts"
import { instrument } from "./transform.ts"

export type { Target } from "./loader.ts"
export type { Activation, CaptureOptions, Snapshot } from "./runtime.ts"
export { poll, type ProbeSource } from "./poll.ts"

/** Install before importing any target modules. The allowlist is local to this process. */
export function installProbes(targets: readonly Target[], options: CaptureOptions) {
	return install(targets, instrument, options)
}
