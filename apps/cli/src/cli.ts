import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import { services, diagnose, serviceMap, topOps } from "./commands/services"
import { traces, trace, span, slowTraces } from "./commands/traces"
import { errors, error } from "./commands/errors"
import { logs, logPatterns } from "./commands/logs"
import { attributes } from "./commands/attributes"
import { freshness, metrics, query, tables } from "./commands/data"
import { promql } from "./commands/promql"
import { timeseries, breakdown, compare, logDiff } from "./commands/analytics"
import { auth, login, logout, whoami } from "./commands/auth"
import { use } from "./commands/config"
import { api, get, patch, post, put } from "./commands/api"
import { start, stop, reset, checkpoint, restore } from "./commands/server"
import { doctor, runCommand, sendTest, status } from "./commands/setup-tools"
import { schema } from "./commands/schema"
import { archive } from "./commands/archive"
import { deleteCommand } from "./commands/delete"
import { update } from "./commands/update"
import { changelog } from "./commands/changelog"
import { onboarding } from "./commands/onboarding"
import { users, user, events } from "./commands/users"
import { mcp } from "./commands/mcp"
import { incidents } from "./commands/incidents"
import { sourcemaps } from "./commands/sourcemaps"
import { deployments } from "./commands/deployments"
import { OutputFormatSetting } from "./lib/output"

// One CLI, two backends. Local mode runs the query-engine helpers against the
// local chDB server; remote mode calls the workspace's v2 API, and its MCP tools
// where v2 has no resource (see core/operations.ts). The mode is resolved at
// runtime (core/mode.ts); `--remote`/`--local` are declared here as shared flags
// so parsing accepts them and `--help` lists them, and the resolver reads argv.
export const cli = Command.make("maple").pipe(
	Command.withDescription(
		"Query Maple telemetry (traces, logs, errors, services) from your terminal. " +
			"Runs against the local binary (`maple start`) or a remote workspace (`maple login`); " +
			"the mode is auto-detected and can be forced with --local / --remote.",
	),
	Command.withSharedFlags({
		remote: Flag.Boolean("remote").pipe(
			Flag.withDescription("Force remote mode (requires `maple login`)"),
			Flag.withDefault(false),
		),
		local: Flag.Boolean("local").pipe(
			Flag.withDescription("Force local mode (requires a running `maple start`)"),
			Flag.withDefault(false),
		),
		debug: Flag.Boolean("debug").pipe(
			Flag.withDescription("Print compiled SQL and per-query timing to stderr"),
			Flag.withDefault(false),
		),
	}),
	Command.withGlobalFlags([OutputFormatSetting]),
	Command.withSubcommands([
		start,
		stop,
		status,
		doctor,
		sendTest,
		runCommand,
		reset,
		checkpoint,
		restore,
		deleteCommand,
		schema,
		archive,
		update,
		changelog,
		services,
		diagnose,
		serviceMap,
		topOps,
		traces,
		trace,
		span,
		slowTraces,
		errors,
		error,
		logs,
		logPatterns,
		logDiff,
		attributes,
		metrics,
		promql,
		users,
		user,
		events,
		mcp,
		incidents,
		timeseries,
		breakdown,
		compare,
		query,
		tables,
		freshness,
		login,
		auth,
		logout,
		whoami,
		onboarding,
		use,
		api,
		get,
		post,
		put,
		patch,
		sourcemaps,
		deployments,
	]),
)
