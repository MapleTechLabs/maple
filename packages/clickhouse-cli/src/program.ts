import { clickHouseProjectRevision, clickHouseSchemaVersion } from "@maple/domain/clickhouse"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Config,
	Effect,
	Exit,
	Option,
	Predicate,
	Record,
	String as Str,
} from "effect"
import type { HttpClient } from "effect/http"
import {
	applyMigrations,
	bundledMigrations,
	dryRun,
	listApplied,
	pendingMigrations,
	pendingSchemaFeatures,
	type ApplyFailure,
} from "./apply"
import { ping, type ClickHouseConfig } from "./client"

const HELP = `@maple/clickhouse-cli — apply Maple's ClickHouse schema

USAGE
  maple-ch <command> [--url <url>] [--user <user>] [--password <pw>] [--database <db>]

COMMANDS
  apply       Apply any unapplied migrations.
  status      Show applied + pending migrations.
  dry-run     Print DDL that would run, no execution.
  version     Print bundled migration count + revision.
  help        Show this help.

CONNECTION
  --url        Default: env MAPLE_CH_URL
  --user       Default: env MAPLE_CH_USER or "default"
  --password   Default: env MAPLE_CH_PASSWORD
  --database   Default: env MAPLE_CH_DATABASE or "default"

EXAMPLES (from the root of the Maple repository)
  bun packages/clickhouse-cli/src/cli.ts apply --url=https://my.ch:8443 --user=maple --password=$PASS
  bun packages/clickhouse-cli/src/cli.ts status
  bun packages/clickhouse-cli/src/cli.ts dry-run | less
`

type Command = Effect.Effect<number, ApplyFailure, HttpClient.HttpClient>

const stdout = (text: string) => Effect.sync(() => process.stdout.write(text))
const stderr = (text: string) => Effect.sync(() => process.stderr.write(text))

/** A flag wins over its environment variable, which wins over the default. */
const setting = (flag: string | undefined, env: string, fallback: string) =>
	flag === undefined
		? Config.option(Config.String(env)).pipe(Config.map(Option.getOrElse(() => fallback)))
		: Config.succeed(flag)

const main = (
	argv: ReadonlyArray<string>,
): Effect.Effect<number, ApplyFailure | Config.ConfigError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const [command, ...rest] = argv
		const { flags, wantsHelp, stray, bare } = parseFlags(rest)
		const valueless = Arr.findFirst(bare, (name) => Arr.contains(FLAG_NAMES, name))
		if (!command || command === "help" || isHelpFlag(command) || wantsHelp) {
			yield* stdout(HELP)
			return 0
		}

		if (command === "version") {
			yield* stdout(
				`bundled migrations: ${bundledMigrations.length}\n` +
					`schema version:     ${clickHouseSchemaVersion}\n` +
					`project revision:   ${clickHouseProjectRevision}\n` +
					`\nNote: this CLI applies the ClickHouse schema but does NOT mark the org\n` +
					`ready in Maple (it never writes Maple's application database). After applying, open\n` +
					`Settings → Data platform (or call the schemaDiff endpoint) so\n` +
					`Maple records schema version ${clickHouseSchemaVersion} and the ingest gateway routes here.\n`,
			)
			return 0
		}

		// `-url=…` or a bare word would otherwise run against whatever the environment names.
		if (stray !== null) {
			// Its value stays out of the output: it can be a password.
			yield* stderr(`unexpected argument: ${Str.split("=")(stray)[0]}\n\n`)
			yield* stderr(HELP)
			return 2
		}
		// Before unknown flags: what follows may be the value, and a password must not be printed.
		if (Option.isSome(valueless)) {
			yield* stderr(`--${valueless.value} needs a value; write --${valueless.value}=<value>\n\n`)
			yield* stderr(HELP)
			return 2
		}
		const unknown = Arr.findFirst(Record.keys(flags), (name) => !Arr.contains(FLAG_NAMES, name))
		if (Option.isSome(unknown)) {
			yield* stderr(`unknown flag: --${unknown.value}\n\n`)
			yield* stderr(HELP)
			return 2
		}
		const config: ClickHouseConfig = yield* Config.all({
			url: setting(flags.url, "MAPLE_CH_URL", ""),
			user: setting(flags.user, "MAPLE_CH_USER", "default"),
			password: setting(flags.password, "MAPLE_CH_PASSWORD", ""),
			database: setting(flags.database, "MAPLE_CH_DATABASE", "default"),
		})

		if (!config.url) {
			yield* stderr("error: --url (or MAPLE_CH_URL) is required\n\n")
			yield* stderr(HELP)
			return 2
		}

		const run: Option.Option<Command> =
			command === "apply"
				? Option.some(runApply(config))
				: command === "status"
					? Option.some(runStatus(config))
					: command === "dry-run"
						? Option.some(runDryRun(config))
						: Option.none()
		if (Option.isNone(run)) {
			yield* stderr(`unknown command: ${command}\n\n`)
			yield* stderr(HELP)
			return 2
		}
		return yield* run.value.pipe(Effect.catch(reportError))
	})

const runApply = (config: ClickHouseConfig): Command =>
	Effect.gen(function* () {
		// Connectivity smoke-test up front so credential errors surface
		// before any DDL hits the wire.
		const version = yield* ping(config)
		yield* stdout(
			`connected to ClickHouse ${version} as ${config.user}@${config.url}/${config.database}\n`,
		)

		const result = yield* applyMigrations(config)
		const lines = [
			...Arr.map(
				result.skipped,
				(m) => `  skip   ${m.version}  ${m.description}${m.reason ? ` (${m.reason})` : ""}\n`,
			),
			...Arr.map(result.applied, (m) => `  apply  ${m.version}  ${m.description}\n`),
			...Arr.map(result.skippedFeatures, (f) => `  skip   feature:${f.id}  ${f.reason}\n`),
			...Arr.map(result.appliedFeatures, (f) => `  apply  feature:${f.id}  ${f.description}\n`),
			`\n${result.applied.length} migrations and ${result.appliedFeatures.length} features applied.\n`,
		]
		yield* Effect.forEach(lines, stdout, { discard: true })
		return 0
	})

const runStatus = (config: ClickHouseConfig): Command =>
	Effect.gen(function* () {
		const applied = yield* listApplied(config)
		const pending = yield* pendingMigrations(config)
		const features = yield* pendingSchemaFeatures(config)
		const lines = [
			"applied:\n",
			...(applied.length === 0 ? ["  (none)\n"] : []),
			...Arr.map(applied, (r) => `  ${r.version}  ${r.applied_at}  ${r.description}\n`),
			"\npending:\n",
			...(pending.length === 0 ? ["  (none)\n"] : []),
			...Arr.map(pending, (m) => `  ${m.version}  ${m.description}\n`),
			"\nfeatures:\n",
			...(features.length === 0 ? ["  (all reconciled)\n"] : []),
			...Arr.map(
				features,
				(f) => `  ${Str.padEnd(11)(f.state)} feature:${f.id}  ${f.reason ?? f.description}\n`,
			),
		]
		yield* Effect.forEach(lines, stdout, { discard: true })
		return 0
	})

const runDryRun = (config: ClickHouseConfig): Command =>
	Effect.gen(function* () {
		const plan = yield* dryRun(config)
		const featurePlan = yield* pendingSchemaFeatures(config)
		const features = Arr.filter(featurePlan, (f) => f.state === "pending")
		if (plan.length === 0 && features.length === 0) {
			yield* stdout("nothing to apply — schema is up to date.\n")
			return 0
		}
		const lines = [
			...Arr.flatMap(plan, (m) => [
				`-- migration ${m.version}\n`,
				...Arr.flatMap(m.statements, (stmt) => [stmt, ";\n"]),
			]),
			...Arr.flatMap(features, (f) => [
				`-- feature ${f.id}: ${f.description}\n`,
				...(f.statements.length === 0 ? [`-- ${f.reason ?? "bookkeeping only"}\n`] : []),
				...Arr.flatMap(f.statements, (statement) => [statement, ";\n"]),
			]),
		]
		yield* Effect.forEach(lines, stdout, { discard: true })
		return 0
	})

const reportError = (error: ApplyFailure): Effect.Effect<number> => {
	if (error._tag === "@maple/clickhouse-cli/ClickHouseError")
		// 401/403 -> bad creds, 4xx -> bad statement, 5xx -> upstream
		return stderr(`ClickHouse rejected: ${error.message}\n`).pipe(Effect.as(error.status >= 500 ? 4 : 3))
	return stderr(`error: ${error.message}\n`).pipe(Effect.as(1))
}

const FLAG_NAMES: ReadonlyArray<string> = ["url", "user", "password", "database"]

const isHelpFlag = (arg: string) => arg === "--help" || arg === "-h"

interface ParsedFlags {
	readonly flags: Record.ReadonlyRecord<string, string>
	readonly wantsHelp: boolean
	/** The first argument that is neither a flag nor a flag's value. */
	readonly stray: string | null
	/** Flags written without a value. */
	readonly bare: ReadonlyArray<string>
}

const NO_FLAGS: ParsedFlags & { readonly consumed: boolean } = {
	flags: Record.empty(),
	wantsHelp: false,
	stray: null,
	bare: [],
	consumed: false,
}

/** `--name=value`, `--name value`, or a bare `--name` (read as "true"); anything else is stray. */
const parseFlags = (args: ReadonlyArray<string>): ParsedFlags =>
	Arr.reduce(args, NO_FLAGS, (state, arg, index): typeof NO_FLAGS => {
		// The value of the flag before it, even when it reads as one: a password can be `-h`.
		if (state.consumed) return { ...state, consumed: false }
		if (isHelpFlag(arg)) return { ...state, wantsHelp: true }
		if (!Str.startsWith("--")(arg)) return { ...state, stray: state.stray ?? arg }
		const eq = Str.indexOf("=")(arg)
		if (Option.isSome(eq))
			return {
				...state,
				flags: Record.set(
					state.flags,
					Str.slice(2, eq.value)(arg),
					Str.slice(Num.increment(eq.value))(arg),
				),
			}
		const next = args[Num.increment(index)]
		const name = Str.slice(2)(arg)
		return next !== undefined && !Str.startsWith("--")(next)
			? { ...state, flags: Record.set(state.flags, name, next), consumed: true }
			: { ...state, flags: Record.set(state.flags, name, "true"), bare: [...state.bare, name] }
	})

/** The command's own exit code; anything it did not handle prints as unexpected and exits 1. */
export const run = (argv: ReadonlyArray<string>) =>
	main(argv).pipe(
		Effect.catchTag("ConfigError", (error) => stderr(`error: ${error.message}\n`).pipe(Effect.as(1))),
		// An interrupt (Ctrl+C, SIGTERM) is not unexpected: let it reach the exit code.
		Effect.catchCauseIf(
			(cause) => !Cause.hasInterruptsOnly(cause),
			(cause) => {
				const error = Cause.squash(cause)
				return stderr(
					`unexpected: ${Predicate.isError(error) ? (error.stack ?? error.message) : String(error)}\n`,
				).pipe(Effect.as(1))
			},
		),
	)

/** The process exit code for a finished run: 130 on an interrupt, the conventional signalled abort. */
export const exitCodeOf = (exit: Exit.Exit<unknown, unknown>): number =>
	Exit.isSuccess(exit)
		? Predicate.isNumber(exit.value)
			? exit.value
			: 1
		: Cause.hasInterruptsOnly(exit.cause)
			? 130
			: 1
