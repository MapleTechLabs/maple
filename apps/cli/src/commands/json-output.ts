import { Number as Num, Effect, String as Str } from "effect"
import { encodeJsonPrettyEffect } from "@maple/local-server/json"

/**
 * Whether JSON output was explicitly requested via `--format json` or `MAPLE_FORMAT=json`.
 * Query commands default to json, whereas store, archive and setup commands default to
 * human-readable text unless the caller opts in. Reads argv up to `--` (last `--format` wins),
 * falling back to `MAPLE_FORMAT` to match the global `--help` contract.
 */
export const jsonFormatRequested = (
	argv: ReadonlyArray<string> = process.argv,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean => {
	let chosen: string | undefined
	for (let i = 0; i < argv.length; i = Num.increment(i)) {
		const arg = argv[i]
		if (arg === "--") break
		if (arg === "--format") {
			const next = argv[Num.increment(i)]
			if (next !== undefined) {
				chosen = next
				i = Num.increment(i)
			}
		} else if (arg !== undefined && Str.startsWith("--format=")(arg)) {
			chosen = Str.slice("--format=".length)(arg)
		}
	}
	return (chosen ?? env["MAPLE_FORMAT"]) === "json"
}

export const writeJson = (value: unknown): Effect.Effect<void> =>
	encodeJsonPrettyEffect(value).pipe(
		// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
		Effect.orDie,
		Effect.flatMap((text) =>
			Effect.sync(() => {
				process.stdout.write(`${text}\n`)
			}),
		),
	)
