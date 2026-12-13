#!/usr/bin/env bun
// Runs `tear test` on every *.tear.ts(x) git knows about. NUL-delimited listing and an argv array
// keep paths with spaces or non-ASCII characters intact; extra arguments go to tear unchanged.
const listing = Bun.spawnSync(
	["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "*.tear.ts", "*.tear.tsx"],
	{ stderr: "inherit" },
)
if (listing.exitCode !== 0) process.exit(listing.exitCode ?? 1)
const files = listing.stdout
	.toString()
	.split("\0")
	.filter((file) => file.length > 0)
const run = Bun.spawnSync(["tear", "test", ...files, ...process.argv.slice(2)], {
	stdio: ["inherit", "inherit", "inherit"],
})
process.exit(run.exitCode ?? 1)
