import type { SourceMap } from "magic-string"

export function uiRuntimeChecks(options?: { test?: boolean }): {
	name: string
	enforce: "pre"
	apply: "serve"
	transform(code: string, id: string): { code: string; map: SourceMap } | undefined
}
