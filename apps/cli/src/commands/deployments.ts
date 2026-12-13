import { parseWarehouseDateTime } from "@maple/query-engine/datetime"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import { Number as Num, Array as Arr, Console, Effect, Option, Redacted, Result, Schema } from "effect"
import { MapleConfig } from "../core/config"
import { buildRecord, type DeploymentRequestError, deploymentsRequest } from "../core/deployments"
import { CliUsageError } from "../lib/errors"
import { printJson, resolveFormat } from "../lib/output"
import { ApiResponseError, ApiTransportError } from "./api"

/** The logged-in workspace; deployments are never recorded on or read from a local server. */
const remoteTarget = Effect.gen(function* () {
	if (Arr.some(process.argv, (arg) => arg === "--local" || /^--local=(?!false$)/.test(arg)))
		return yield* new CliUsageError({
			message: "deployments live in a remote workspace; --local is not supported",
			hint: "drop --local",
		})
	const config = yield* MapleConfig
	const target = Option.all({ apiUrl: config.apiUrl, token: config.token })
	if (Option.isNone(target))
		return yield* new CliUsageError({
			message: "not logged in to a Maple workspace",
			hint: "run `maple login`, or set MAPLE_API_URL and MAPLE_API_TOKEN",
		})
	return { apiUrl: target.value.apiUrl, token: Redacted.value(target.value.token) }
})

const toCliError = (error: DeploymentRequestError) =>
	error.status === undefined
		? new ApiTransportError({ message: error.message })
		: error.status === 401
			? new ApiResponseError({
					status: error.status,
					message: error.message,
					hint: "run `maple login` again",
				})
			: new ApiResponseError({ status: error.status, message: error.message })

const record = Command.make("record", {
	stack: Flag.String("stack").pipe(Flag.withDescription("What was deployed: the app, stack or service")),
	stage: Flag.String("stage").pipe(Flag.withDescription("The stage deployed, e.g. prd")),
	service: Flag.String("service").pipe(
		Flag.withDescription("Service this deploy shipped (OTel service.name), repeatable; at least one"),
		Flag.atLeast(0),
	),
	release: Flag.optional(
		Flag.String("release").pipe(
			Flag.withDescription("Commit shipped; defaults to GITHUB_SHA in GitHub Actions"),
		),
	),
	environment: Flag.optional(
		Flag.String("environment").pipe(
			Flag.withDescription("deployment.environment.name the deploy targets"),
		),
	),
	outcome: Flag.Literals("outcome", ["succeeded", "failed"]).pipe(
		Flag.withDescription("How the deploy ended; record failed deploys too"),
		Flag.withDefault("succeeded" as const),
	),
	idempotencyKey: Flag.optional(
		Flag.String("idempotency-key").pipe(
			Flag.withDescription("Retry key; defaults to the GitHub Actions run id and attempt"),
		),
	),
	dryRun: Flag.Boolean("dry-run").pipe(
		Flag.withDescription("Print exactly what would be uploaded, and upload nothing"),
		Flag.withDefault(false),
	),
}).pipe(
	Command.withDescription(
		"Record a deploy in the logged-in workspace: its release, outcome and the services it shipped. An Alchemy stack records its resource graph itself with recordDeploys from @maple/alchemy",
	),
	Command.withHandler((args) =>
		Effect.gen(function* () {
			const body = yield* Effect.fromResult(
				buildRecord({
					stack: args.stack,
					stage: args.stage,
					services: args.service,
					release: args.release,
					environment: args.environment,
					outcome: args.outcome,
					idempotencyKey: args.idempotencyKey,
					env: process.env,
				}),
			)
			const summary = `release ${body.release ?? "unknown"}, services ${Arr.join(body.services ?? [], ", ")}`
			if (args.dryRun) {
				yield* printJson(body)
				return yield* Console.error(
					`dry run: would record ${args.stack}/${args.stage} (${summary}); nothing uploaded`,
				)
			}
			const { apiUrl, token } = yield* remoteTarget
			const saved = yield* deploymentsRequest({
				apiUrl,
				token,
				method: "POST",
				path: "",
				body,
			}).pipe(Effect.mapError(toCliError))
			const decoded = Schema.decodeUnknownResult(IdOnly)(saved)
			if (Result.isFailure(decoded)) {
				return yield* Console.error(
					`sent ${args.stack}/${args.stage} (${summary}), but the response did not confirm it; check \`maple deployments list\``,
				)
			}
			yield* Console.log(`recorded ${args.stack}/${args.stage} as ${decoded.success.id} (${summary})`)
		}),
	),
)

const IdOnly = Schema.Struct({ id: Schema.String })

const timing = {
	started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
	finished_at: Schema.optionalKey(Schema.String),
	created_at: Schema.String,
}
const when = (d: { created_at: string; started_at?: string | null; finished_at?: string }) => {
	const finish = d.finished_at ?? d.created_at
	if (!d.started_at) return finish
	const elapsed = Num.subtract(parseWarehouseDateTime(finish), parseWarehouseDateTime(d.started_at))
	return `${finish}  ${Num.round(Num.divideUnsafe(elapsed, 1000), 0)}s`
}
const ListRow = Schema.Struct({
	id: Schema.String,
	stack: Schema.String,
	stage: Schema.String,
	release: Schema.NullOr(Schema.String),
	outcome: Schema.String,
	resource_count: Schema.Number,
	...timing,
})
const ListBody = Schema.Struct({
	data: Schema.Array(ListRow),
	has_more: Schema.optionalKey(Schema.Boolean),
	next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const list = Command.make("list", {
	stack: Flag.optional(Flag.String("stack")),
	stage: Flag.optional(Flag.String("stage")),
	limit: Flag.Int("limit").pipe(
		Flag.withDescription("Deploys per page (1 to 100)"),
		Flag.withDefault(20),
		Flag.filter(
			(n) => n >= 1 && n <= 100,
			() => "a whole number from 1 to 100",
		),
	),
	cursor: Flag.optional(Flag.String("cursor")).pipe(
		Flag.withDescription("The cursor a previous page printed, for the page after it"),
	),
}).pipe(
	Command.withDescription("List recorded deploys, newest first"),
	Command.withHandler(({ stack, stage, limit, cursor }) =>
		Effect.gen(function* () {
			const { apiUrl, token } = yield* remoteTarget
			const params = new URLSearchParams([
				...Option.toArray(Option.map(stack, (s) => ["stack", s] as [string, string])),
				...Option.toArray(Option.map(stage, (s) => ["stage", s] as [string, string])),
				["limit", String(limit)],
				...Option.toArray(Option.map(cursor, (s) => ["cursor", s] as [string, string])),
			])
			const body = yield* deploymentsRequest({
				apiUrl,
				token,
				method: "GET",
				path: params.size === 0 ? "" : `?${params.toString()}`,
			}).pipe(Effect.mapError(toCliError))
			const rows = yield* Effect.fromResult(Schema.decodeUnknownResult(ListBody)(body)).pipe(
				Effect.mapError(
					() => new CliUsageError({ message: "unexpected response from the workspace" }),
				),
			)
			const format = yield* resolveFormat
			if (format === "json") yield* printJson(body)
			else if (rows.data.length === 0) yield* Console.error("no deployments recorded")
			else
				yield* Effect.forEach(
					rows.data,
					(d) =>
						Console.log(
							`${d.id}  ${when(d)}  ${d.stack}/${d.stage}  ${d.release ?? "-"}  ${d.outcome}  ${d.resource_count} resources`,
						),
					{ discard: true },
				)
			if (rows.has_more === true && typeof rows.next_cursor === "string")
				// The cursor pages the filtered list, so the hint repeats the filters.
				yield* Console.error(
					`more deploys available: rerun with ${Arr.join(
						[
							"maple deployments list",
							...Option.toArray(Option.map(stack, (s) => `--stack ${s}`)),
							...Option.toArray(Option.map(stage, (s) => `--stage ${s}`)),
							`--limit ${limit}`,
							`--cursor ${rows.next_cursor}`,
						],
						" ",
					)}`,
				)
		}),
	),
)

const Edge = Schema.Struct({
	from: Schema.String,
	to: Schema.String,
	kind: Schema.String,
	via: Schema.optionalKey(Schema.String),
})
const Ref = Schema.Struct({ fqn: Schema.String, type: Schema.String })
const Detail = Schema.Struct({
	id: Schema.String,
	stack: Schema.String,
	stage: Schema.String,
	release: Schema.NullOr(Schema.String),
	outcome: Schema.String,
	services: Schema.Array(Schema.String),
	...timing,
	previous_id: Schema.NullOr(Schema.String),
	snapshot: Schema.NullOr(
		Schema.Struct({
			region: Schema.optionalKey(Schema.String),
			resources: Schema.Array(
				Schema.Struct({
					fqn: Schema.String,
					type: Schema.String,
					service: Schema.optionalKey(Schema.String),
					release: Schema.optionalKey(Schema.String),
				}),
			),
			edges: Schema.Array(Edge),
		}),
	),
	diff: Schema.NullOr(
		Schema.Struct({
			added: Schema.Array(Ref),
			removed: Schema.Array(Ref),
			changed: Schema.Array(Schema.Struct({ fqn: Schema.String, keys: Schema.Array(Schema.String) })),
			unsettled: Schema.Array(Schema.Struct({ fqn: Schema.String, status: Schema.String })),
			edgesAdded: Schema.Array(Edge),
			edgesRemoved: Schema.Array(Edge),
		}),
	),
})

const edgeLine = (e: typeof Edge.Type) =>
	`${e.from} -${e.kind}-> ${e.to}${e.via === undefined ? "" : ` (${e.via})`}`

const show = Command.make("show", {
	id: Argument.String("id").pipe(Argument.withDescription("Deployment id, depl_…")),
	all: Flag.Boolean("all").pipe(
		Flag.withDescription("Include deploy-time dependency edges (depends_on)"),
		Flag.withDefault(false),
	),
}).pipe(
	Command.withDescription(
		"Show a recorded deploy: its runtime wiring and what changed since the deploy before it",
	),
	Command.withHandler(({ id, all }) =>
		Effect.gen(function* () {
			// Deploy-time dependency edges only with --all, in the wiring and in the diff.
			const shown = (e: { readonly kind: string }) => all || e.kind !== "depends_on"
			const { apiUrl, token } = yield* remoteTarget
			const body = yield* deploymentsRequest({
				apiUrl,
				token,
				method: "GET",
				path: `/${encodeURIComponent(id)}`,
			}).pipe(Effect.mapError(toCliError))
			const d = yield* Effect.fromResult(Schema.decodeUnknownResult(Detail)(body)).pipe(
				Effect.mapError(
					() => new CliUsageError({ message: "unexpected response from the workspace" }),
				),
			)
			if ((yield* resolveFormat) === "json") {
				yield* printJson(body)
				return
			}
			yield* Console.log(
				`${d.id}  ${d.stack}/${d.stage}  ${d.outcome}  release ${d.release ?? "-"}  ${when(d)}`,
			)
			if (d.services.length > 0) yield* Console.log(`services: ${Arr.join(d.services, ", ")}`)
			if (d.snapshot !== null) {
				if (d.snapshot.region) yield* Console.log("region: " + d.snapshot.region)
				const services = Arr.filter(d.snapshot.resources, (r) => r.service !== undefined)
				yield* Console.log(
					`\nresources: ${d.snapshot.resources.length}, declaring a service: ${services.length}`,
				)
				yield* Effect.forEach(
					services,
					(r) =>
						Console.log(
							`  ${r.fqn} (${r.type}) reports as ${r.service}${r.release ? " (target " + r.release + ")" : ""}`,
						),
					{
						discard: true,
					},
				)
				const edges = Arr.filter(d.snapshot.edges, shown)
				yield* Console.log(
					`\nwiring (${edges.length}${all ? "" : ", deploy-time dependencies hidden"}):`,
				)
				yield* Effect.forEach(edges, (e) => Console.log(`  ${edgeLine(e)}`), { discard: true })
			}
			if (d.diff !== null) {
				const diff = d.diff
				yield* Console.log(`\nsince ${d.previous_id ?? "the first deploy (everything is new)"}:`)
				const lines = [
					...Arr.map(diff.added, (r) => `  + ${r.fqn} (${r.type})`),
					...Arr.map(diff.removed, (r) => `  - ${r.fqn} (${r.type})`),
					...Arr.map(diff.changed, (r) => `  ~ ${r.fqn}: ${Arr.join(r.keys, ", ")}`),
					...Arr.map(diff.unsettled, (r) => `  ! ${r.fqn} left ${r.status}`),
					...Arr.map(Arr.filter(diff.edgesAdded, shown), (e) => `  + ${edgeLine(e)}`),
					...Arr.map(Arr.filter(diff.edgesRemoved, shown), (e) => `  - ${edgeLine(e)}`),
				]
				yield* Console.log(
					lines.length === 0
						? "  no changes"
						: Arr.join(d.previous_id === null ? Arr.take(lines, 10) : lines, "\n"),
				)
				if (d.previous_id === null && lines.length > 10)
					yield* Console.log(`  … ${Num.subtract(lines.length, 10)} more`)
			}
		}),
	),
)

export const deployments = Command.make("deployments").pipe(
	Command.withDescription("Record deploys from CI and inspect what each one changed"),
	Command.withSubcommands([record, list, show]),
)
