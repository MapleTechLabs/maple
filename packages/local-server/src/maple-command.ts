import { Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { DEFAULT_LOCAL_PORT, defaultBindHost, normalizeHost } from "./local-address"

export const defaultDataDir = (): string => join(homedir(), ".maple", "data")

/**
 * Collapse the home directory to `~` for tidy paths. Only at a path boundary:
 * `/home/bobby` under `HOME=/home/bob` must stay as is, because the result is
 * pasted into destructive recovery hints.
 */
export const prettyPath = (p: string, home: string = homedir()): string =>
	p === home || Str.startsWith(`${home}${sep}`)(p) ? `~${Str.slice(home.length)(p)}` : p

/** Quote a value for a pasteable shell command; plain words stay bare. */
export const shellWord = (value: string): string =>
	/^[\w@%+=:,./~-]+$/.test(value) ? value : `'${Str.replaceAll("'", "'\\''")(value)}'`

/**
 * The non-default target flags of the invocation that printed a hint. Every
 * suggested command must carry them: `maple reset --yes` pasted from a
 * `--data-dir X` run would otherwise wipe the DEFAULT store.
 */
export interface CommandScope {
	readonly dataDir?: string
	readonly port?: number
	readonly host?: string
}

type CommandScopeDraft = { -readonly [K in keyof CommandScope]: CommandScope[K] }

export const commandScope = (options: {
	readonly dataDir: string
	readonly port?: number
	readonly host?: string
}): CommandScope => {
	const scope: CommandScopeDraft = {}
	if (resolve(options.dataDir) !== resolve(defaultDataDir())) scope.dataDir = resolve(options.dataDir)
	if (options.port !== undefined && options.port !== DEFAULT_LOCAL_PORT) scope.port = options.port
	const host = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.host), normalizeHost))
	if (host !== undefined && host !== defaultBindHost()) scope.host = host
	return scope
}

/** Which scope flags each subcommand accepts; the others would be rejected. */
const SCOPE_FLAGS = {
	start: ["dataDir", "port", "host"],
	checkpoint: ["dataDir", "port", "host"],
	stop: ["dataDir"],
	reset: ["dataDir"],
	restore: ["dataDir"],
	schema: ["dataDir"],
} satisfies Record<string, ReadonlyArray<keyof CommandScope>>

const acceptedScopeFlags = (subcommand: string): ReadonlyArray<keyof CommandScope> =>
	Option.match(
		Arr.findFirst(Rec.toEntries(SCOPE_FLAGS), ([name]) => name === subcommand),
		{ onNone: () => [], onSome: ([, flags]) => flags },
	)

const dataDirWord = (dataDir: string): string =>
	shellWord(prettyPath(dataDir)) === prettyPath(dataDir) ? prettyPath(dataDir) : shellWord(dataDir)

/** `maple <args>` plus the scope flags that subcommand accepts. */
export const mapleCommand = (args: string, scope: CommandScope): string => {
	const accepted = acceptedScopeFlags(Str.split(" ")(args)[0] ?? "")
	const flags = [
		...(accepted.includes("dataDir") && scope.dataDir !== undefined
			? [`--data-dir ${dataDirWord(scope.dataDir)}`]
			: []),
		...(accepted.includes("port") && scope.port !== undefined ? [`--port ${scope.port}`] : []),
		...(accepted.includes("host") && scope.host !== undefined ? [`--host ${shellWord(scope.host)}`] : []),
	]
	return Arr.join(["maple", args, ...flags], " ")
}
