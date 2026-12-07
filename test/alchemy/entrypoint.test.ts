import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { String as Str } from "effect"
import { expect, test } from "vitest"

const ENTRYPOINT_PATH = fileURLToPath(
	new URL("../../apps/ingest/docker/entrypoint.sh", import.meta.url),
)

const writeStub = (dir: string, name: string, body: string) => {
	const file = join(dir, name)
	writeFileSync(file, `#!/bin/sh\nset -eu\n${body}\n`)
	chmodSync(file, 0o755)
}

const runEntrypointWithStubs = ({
	uid,
	findOutput,
	args,
}: {
	readonly uid: string
	readonly findOutput: string
	readonly args: ReadonlyArray<string>
}) => {
	const sandbox = mkdtempSync(join(tmpdir(), "maple-entrypoint-"))
	const binDir = join(sandbox, "bin")
	const walDir = join(sandbox, "wal")
	mkdirSync(binDir, { recursive: true })
	mkdirSync(walDir, { recursive: true })

	writeStub(binDir, "id", `printf '%s\\n' '${uid}'`)
	writeStub(binDir, "find", findOutput.length > 0 ? `printf '%s\\n' '${findOutput}'` : "true")
	writeStub(binDir, "chown", 'printf "CHOWN %s\\n" "$*"')
	writeStub(binDir, "setpriv", 'printf "SETPRIV %s\\n" "$*"')

	try {
		const output = execFileSync("sh", [ENTRYPOINT_PATH, ...args], {
			encoding: "utf8",
			env: {
				PATH: `${binDir}:/usr/bin:/bin`,
				INGEST_QUEUE_DIR: walDir,
			},
		})
		return { walDir, lines: Str.split("\n")(Str.trim(output)) }
	} finally {
		rmSync(sandbox, { recursive: true, force: true })
	}
}

test("root handover chowns root-owned WAL entries and execs setpriv into uid/gid 10001 with all caps cleared", () => {
	const { walDir, lines } = runEntrypointWithStubs({
		uid: "0",
		findOutput: "/wal/shard-0",
		args: ["--probe"],
	})
	expect(lines).toEqual([
		`CHOWN -R 10001:10001 ${walDir}`,
		"SETPRIV --reuid=10001 --regid=10001 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- /usr/local/bin/maple-ingest --probe",
	])
})

test("root handover skips chown when WAL is already owned by 10001 and still drops privileges via setpriv", () => {
	const { lines } = runEntrypointWithStubs({
		uid: "0",
		findOutput: "",
		args: [],
	})
	expect(lines).toEqual([
		"SETPRIV --reuid=10001 --regid=10001 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- /usr/local/bin/maple-ingest",
	])
})
