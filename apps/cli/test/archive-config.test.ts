import { Effect } from "effect"
import { it } from "@effect/vitest"
import { strictEqual, throws } from "node:assert"
import { DEFAULT_ARCHIVE_TUNING, resolveArchiveTuning } from "@maple/local-server/archives/config"

const base = { archiveDir: "/tmp/archive", scratchRoot: "/tmp/scratch" }

it("archive tuning config", () => {
	// overrides individual knobs while keeping the rest at defaults
	const tuning = Effect.runSync(resolveArchiveTuning({ ...base, writerThreads: 4, rowGroupRows: 50_000 }))
	strictEqual(tuning.writerThreads, 4)
	strictEqual(tuning.rowGroupRows, 50_000)
	strictEqual(tuning.maxShardRows, DEFAULT_ARCHIVE_TUNING.maxShardRows)

	// rejects a non-positive writer thread count
	throws(() => Effect.runSync(resolveArchiveTuning({ ...base, writerThreads: 0 })), /writerThreads/)

	// rejects a fractional row-group size
	throws(() => Effect.runSync(resolveArchiveTuning({ ...base, rowGroupRows: 10.5 })), /rowGroupRows/)

	// rejects a row group larger than the max shard
	throws(
		() =>
			Effect.runSync(resolveArchiveTuning({ ...base, rowGroupRows: 1_000_000, maxShardRows: 500_000 })),
		/rowGroupRows must not exceed maxShardRows/,
	)

	// rejects a max shard byte budget too small for one row group
	throws(
		() => Effect.runSync(resolveArchiveTuning({ ...base, maxShardBytes: 1024, rowGroupRows: 10_000 })),
		/too small for rowGroupRows/,
	)

	// rejects a free-space reserve larger than the target chunk
	throws(
		() =>
			Effect.runSync(
				resolveArchiveTuning({
					...base,
					minFreeSpaceReserve: 2 * 1024 * 1024 * 1024,
					targetChunkBytes: 1024 * 1024 * 1024,
				}),
			),
		/minFreeSpaceReserve must be smaller than targetChunkBytes/,
	)

	// rejects an implausibly large writer thread count
	throws(() => Effect.runSync(resolveArchiveTuning({ ...base, writerThreads: 100 })), /writerThreads/)

	// rejects a missing archive directory
	throws(() => Effect.runSync(resolveArchiveTuning({ scratchRoot: "/tmp/scratch" })), /archive directory/)

	// rejects a missing scratch root
	throws(() => Effect.runSync(resolveArchiveTuning({ archiveDir: "/tmp/archive" })), /scratch root/)
})
