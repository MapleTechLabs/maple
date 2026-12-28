/** Scans the lists show as running, whoever started them: polled until they settle. */
import { REPO_SCAN_ABANDONED_AFTER_MS } from "@maple/domain/repo-scan"
import { Number as Num, Array as Arr, String as Str } from "effect"

type Repository = Readonly<{
	latestScan: Readonly<{ id: string; status: string; startedAt: number }> | null
}>

/**
 * The ids of the scans running at `nowMs`, as one key: it changes when one starts or settles. One
 * running past the server's own limit was lost with its worker, and is not waited for.
 */
export const runningKeyOf = (repositories: ReadonlyArray<Repository>, nowMs: number): string =>
	Arr.join(
		Arr.flatMap(repositories, ({ latestScan: scan }) =>
			scan !== null &&
			scan.status === "running" &&
			Num.subtract(nowMs, scan.startedAt) < REPO_SCAN_ABANDONED_AFTER_MS
				? [scan.id]
				: [],
		),
		",",
	)

/** Whether a scan that was running no longer is. */
export const hasStopped = (before: string, now: string): boolean =>
	before !== "" && Arr.some(Str.split(",")(before), (id) => !Arr.contains(Str.split(",")(now), id))
