/**
 * Auth mode parsing, as a leaf: `Env` validates `MAPLE_AUTH_MODE` at boot and must not
 * load this package's Clerk client and HTTP schemas to do it.
 */
import type { AuthMode } from "@maple/primitives"
import { Result, String as Str } from "effect"

export const DEFAULT_AUTH_MODE: AuthMode = "self_hosted"

/**
 * Parses `MAPLE_AUTH_MODE` (trimmed, case-insensitive). Blank/whitespace resolves to the
 * default (`self_hosted`), matching deploy-time `plainWithDefault`; any other unrecognised
 * value fails so a typo cannot silently fall back to self-hosted mode.
 */
export const parseAuthMode = (raw: string): Result.Result<AuthMode, string> => {
	const trimmed = Str.trim(raw)
	const normalized = Str.toLowerCase(trimmed)
	if (normalized === "") return Result.succeed(DEFAULT_AUTH_MODE)
	if (normalized === "clerk") return Result.succeed("clerk")
	if (normalized === "self_hosted") return Result.succeed("self_hosted")
	return Result.fail(`MAPLE_AUTH_MODE must be either 'clerk' or 'self_hosted' (got '${trimmed}')`)
}
