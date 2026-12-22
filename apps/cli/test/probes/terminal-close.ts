// Run by ../terminal-close.test.ts: a server's scope, held open under the terminal-close listener.
import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { stopOnTerminalClose } from "../../src/commands/server"

const say = (line: string) => Effect.sync(() => process.stdout.write(`${line}\n`))

BunRuntime.runMain(
	Effect.scoped(
		Effect.gen(function* () {
			yield* Effect.acquireRelease(Effect.void, () => say("store closed"))
			yield* stopOnTerminalClose(process.argv[2] === "terminal")
			yield* say("ready")
			return yield* Effect.never
		}),
	),
)
