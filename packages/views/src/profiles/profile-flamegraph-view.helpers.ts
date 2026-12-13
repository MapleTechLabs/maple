import { formatBytes, formatDuration, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { type ProfileNode } from "./profile-tree"

// Framework-free state, ids and helpers the Effect UI kit reads.

/** A profile value in its unit: CPU or wall time, bytes, or a plain count. */
/** What `profileSummary` reads of a profile. */
export interface ProfileTotals {
	readonly sampleType: string
	readonly sampleUnit: string
	readonly totalValue: number
	readonly totalStacks: number
	readonly durationNano: number
	/** The stacks read, which a capped read leaves short of `totalStacks`. */
	readonly stacks: ReadonlyArray<unknown>
}

/** The profile's total and stack count. Only CPU time reads as time on CPU and average cores. */
export const profileSummary = (profile: ProfileTotals): string => {
	const stacks =
		profile.stacks.length < profile.totalStacks
			? `heaviest ${formatNumber(profile.stacks.length)} of ${formatNumber(profile.totalStacks)} distinct stacks`
			: `${formatNumber(profile.totalStacks)} distinct stacks`
	const value = formatProfileValue(profile.totalValue, profile.sampleUnit)
	if (profile.sampleType !== "cpu") return `${value}, ${stacks}`
	if (profile.sampleUnit !== "nanoseconds" || profile.durationNano === 0)
		return `${value} on CPU, ${stacks}`
	const cores = Num.divideUnsafe(profile.totalValue, profile.durationNano)
	return `${value} on CPU, ${cores.toFixed(2)} cores on average, ${stacks}`
}

export const formatProfileValue = (value: number, unit: string): string => {
	if (unit === "nanoseconds") return formatDuration(Num.divideUnsafe(value, 1_000_000))
	if (unit === "bytes") return formatBytes(value)
	return formatNumber(value)
}

export const sourceOf = (frame: Pick<ProfileNode, "file" | "line">): string =>
	frame.file === "" ? "" : frame.line > 0 ? `${frame.file}:${frame.line}` : frame.file

/** A source short enough for a table cell: from the package for a dependency, else the last folders. */
export const shortSource = (frame: Pick<ProfileNode, "file" | "line">): string => {
	if (frame.file === "") return ""
	const marker = "node_modules/"
	const path = Option.match(Str.lastIndexOf(marker)(frame.file), {
		onNone: () => Arr.join(Arr.takeRight(Str.split(frame.file, "/"), 3), "/"),
		onSome: (at) => Str.slice(Num.sum(at, marker.length))(frame.file),
	})
	return frame.line > 0 ? `${path}:${frame.line}` : path
}

export const share = (part: number, whole: number): string =>
	formatPercent(whole === 0 ? 0 : Num.divideUnsafe(part, whole))
