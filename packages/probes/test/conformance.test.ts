import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))

it.each([process.execPath, "bun"])(
	"follows the protocol on %s",
	async (runtime) => {
		const { stdout } = await promisify(execFile)(process.execPath, [
			path("../conformance/run.ts"),
			runtime,
			path("./conformance-app.ts"),
		])
		expect(stdout).toContain("This SDK follows the protocol.")
	},
	60_000,
)
