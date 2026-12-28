/** Scans the lists show as running, whoever started them: polled until they settle. */
import { Number as Num, Array as Arr, Duration, String as Str } from "effect"

type Repository = Readonly<{
	latestScan: Readonly<{ id: string; status: string; startedAt: number }> | null
}>

/** Longer than any scan may take: past it a scan still marked running was lost. */
const RUNNING_LIMIT = Duration.minutes(15)

/** The ids of the scans running at `nowMs`, as one key: it changes when one starts or settles. */
export const runningKeyOf = (repositories: ReadonlyArray<Repository>, nowMs: number): string =>
	Arr.join(
		Arr.flatMap(repositories, ({ latestScan: scan }) =>
			scan !== null &&
			scan.status === "running" &&
			Num.subtract(nowMs, scan.startedAt) < Duration.toMillis(RUNNING_LIMIT)
				? [scan.id]
				: [],
		),
		",",
	)

/** Whether a scan that was running no longer is. */
export const hasStopped = (before: string, now: string): boolean =>
	before !== "" && Arr.some(Str.split(",")(before), (id) => !Arr.contains(Str.split(",")(now), id))
