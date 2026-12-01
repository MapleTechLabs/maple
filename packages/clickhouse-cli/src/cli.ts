#!/usr/bin/env bun
import { BunRuntime } from "@effect/platform-bun"
import { clickHouseProjectRevision, clickHouseSchemaVersion } from "@maple/domain/clickhouse"
import {
	Array as Arr,
	Cause,
	Config,
	Effect,
	Exit,
	Option,
	Predicate,
	Record,
	Runtime,
	String as Str,
} from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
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

EXAMPLES
  bunx @maple/clickhouse-cli@latest apply --url=https://my.ch:8443 --user=maple --password=$PASS
  bunx @maple/clickhouse-cli@latest status
  bunx @maple/clickhouse-cli@latest dry-run | less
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
		if (!command || command === "help" || command === "--help" || command === "-h") {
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
					`Settings → BYO Backend → ClickHouse (or call the schemaDiff endpoint) so\n` +
					`Maple records schema version ${clickHouseSchemaVersion} and the ingest gateway routes here.\n`,
			)
			return 0
		}

		const flags = parseFlags(rest)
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

interface Flags {
	readonly url?: string
	readonly user?: string
	readonly password?: string
	readonly database?: string
}

/** `--name=value`, `--name value`, or a bare `--name` (read as "true"); anything else is ignored. */
const parseFlags = (args: ReadonlyArray<string>): Flags => {
	const parsed = Arr.reduce(
		args,
		{ flags: Record.empty<string, string>(), consumed: false },
		(state, arg, index) => {
			if (state.consumed) return { ...state, consumed: false }
			if (!Str.startsWith("--")(arg)) return state
			const eq = Str.indexOf("=")(arg)
			if (Option.isSome(eq))
				return {
					...state,
					flags: Record.set(state.flags, Str.slice(2, eq.value)(arg), Str.slice(eq.value + 1)(arg)),
				}
			const next = args[index + 1]
			const name = Str.slice(2)(arg)
			return next !== undefined && !Str.startsWith("--")(next)
				? { flags: Record.set(state.flags, name, next), consumed: true }
				: { ...state, flags: Record.set(state.flags, name, "true") }
		},
	)
	return parsed.flags
}

/** The command's own exit code; anything it did not handle prints as unexpected and exits 1. */
const program = main(process.argv.slice(2)).pipe(
	Effect.catchTag("ConfigError", (error) => stderr(`error: ${error.message}\n`).pipe(Effect.as(1))),
	// An interrupt (Ctrl+C, SIGTERM) is not unexpected: let it reach teardown.
	Effect.catchCauseIf(
		(cause) => !Cause.hasInterruptsOnly(cause),
		(cause) => {
			const error = Cause.squash(cause)
			return stderr(
				`unexpected: ${Predicate.isError(error) ? (error.stack ?? error.message) : String(error)}\n`,
			).pipe(Effect.as(1))
		},
	),
	// The CLI's entry point: the one place its layer is provided.
	// oxlint-disable-next-line effecttsgo/strict-effect-provide
	Effect.provide(FetchHttpClient.layer),
)

/** 130 on an interrupt, the conventional exit for a signalled abort. */
const teardown: Runtime.Teardown = (exit) =>
	process.exit(
		Exit.isSuccess(exit)
			? Predicate.isNumber(exit.value)
				? exit.value
				: 1
			: Cause.hasInterruptsOnly(exit.cause)
				? 130
				: 1,
	)

BunRuntime.runMain(program, { teardown, disableErrorReporting: true })
