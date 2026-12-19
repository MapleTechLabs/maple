import { strictEqual } from "node:assert"
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, String as Str } from "effect"
import { it } from "vitest"
import {
	ensureEventConsumerToken,
	eventConsumerTokenMatches,
	eventConsumerTokenPath,
} from "@maple/local-server/eventing/consumer-auth"

it("local event consumer authorization", async () => {
	{
		// creates a stable private token separate from the data directory
		const parent = mkdtempSync(join(tmpdir(), "maple-event-consumer-auth-"))
		const dataDir = join(parent, "data")
		mkdirSync(dataDir)
		try {
			const first = await Effect.runPromise(ensureEventConsumerToken(dataDir))
			const second = await Effect.runPromise(ensureEventConsumerToken(dataDir))
			strictEqual(first.length, 64)
			strictEqual(second, first)
			strictEqual(statSync(eventConsumerTokenPath(dataDir)).mode & 0o777, 0o600)
			strictEqual(eventConsumerTokenMatches(first, first), true)
			strictEqual(eventConsumerTokenMatches(first, `${first}0`), false)
			strictEqual(eventConsumerTokenMatches(first, null), false)
		} finally {
			rmSync(parent, { recursive: true, force: true })
		}
	}
	{
		// refuses a symlink in place of the token
		const parent = mkdtempSync(join(tmpdir(), "maple-event-consumer-auth-"))
		const dataDir = join(parent, "data")
		mkdirSync(dataDir)
		try {
			symlinkSync(join(parent, "target"), eventConsumerTokenPath(dataDir))
			let message = ""
			try {
				await Effect.runPromise(ensureEventConsumerToken(dataDir))
			} catch (error) {
				message = error instanceof Error ? error.message : String(error)
			}
			strictEqual(Str.includes("not a real file")(message), true)
		} finally {
			rmSync(parent, { recursive: true, force: true })
		}
	}
})
