import { Array as Arr, Clock, Effect, Number as Num, Option, Schema } from "effect"
import type { V2Migration } from "@maple/domain/http/v2"
import {
	MIGRATION_CHECK_DAYS,
	MIGRATION_ITEMS_PER_REPORT,
	MIGRATION_DAY_MS,
	MIGRATION_NAME_MAX,
	MIGRATION_SERVICES_MAX,
	MIGRATION_TOOLS_MAX,
	MigrationScope,
	READY_MIGRATION_TOOLS,
	type MigrationConflictError,
	type MigrationInvalidError,
	type MigrationNotFoundError,
	type MigrationUnavailableError,
} from "@maple/domain/migration/model"
import { dayCheckOf, MATCH_RULE } from "@maple/domain/migration/check"
import {
	MigrationCheckSummary,
	MigrationComparisonNote,
	MigrationExpectedValue,
	MigrationItemReport,
	MigrationProblemReport,
	MigrationPullRequestReport,
	MigrationServiceReport,
	MigrationToolReport,
} from "@maple/domain/migration/reports"
import type { MigrationReportOutput } from "@maple/mcp-outputs"
import { isoTimestamp, type V2MigrationDay, type V2MigrationItem } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { MigrationService } from "@maple/backend-core/migration/MigrationService"
import { requireMigrations } from "@maple/backend-core/migration/require-migrations"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import {
	McpAuthInvalidError,
	McpInvalidInputError,
	McpUnavailableError,
	type McpToolRegistrar,
} from "./types"
import { toMcpHttpError } from "../lib/map-http-error"
import { compareItem } from "../lib/migration-compare"
import {
	LIKELY_CAUSES,
	migrationCounts,
	checkTotals,
	migrationInstructions,
	NO_MIGRATION,
	numberOf,
	waitingForOthers,
} from "../lib/migration-instructions"
import { untrustedName, untrustedText } from "../lib/format"
import * as P from "../lib/params"
import { doc, type DocBlock } from "../lib/tool-doc"
import { CurrentMcpTenant } from "../tenant"

const UNDECIDED_ITEMS_SHOWN = 20
const ITEMS_TO_CHECK_SHOWN = 20
const DAYS_SHOWN = 10
/** A longer period says nothing more, and a wide one is slow in both tools. */
const COMPARE_DAYS_MAX = 31

type Position = Omit<typeof MigrationReportOutput.Type, "message">

const positionOf = (migration: V2Migration | null, pageUrl: string): Position =>
	migration === null
		? { nextStep: null, pageUrl, ...NO_MIGRATION, waitingFor: [] }
		: {
				nextStep: migration.next_step,
				pageUrl,
				...migrationInstructions(migration),
				waitingFor: waitingForOthers(migration),
			}

/** Passes with time, unlike `McpUnavailableError`. A report can be sent again: it replaces the first. */
const unavailable = (tool: string) => (error: MigrationUnavailableError) =>
	Effect.fail(toMcpHttpError(tool)(error))

/** The caller's tenant and the migrations, once their org is in the `migrations` rollout. */
const enabledMigrations = Effect.fnUntraced(function* (tool: string) {
	const tenant = yield* CurrentMcpTenant
	const featureFlags = yield* OrganizationFeatureFlagsService
	yield* requireMigrations(featureFlags, tenant.orgId).pipe(
		Effect.catchTags({
			"@maple/http/errors/MigrationsDisabledError": () =>
				Effect.fail(
					new McpUnavailableError({
						message: `${tool}: migrations are not available to this organization yet.`,
						capability: "migrations",
					}),
				),
			"@maple/http/errors/MigrationUnavailableError": unavailable(tool),
		}),
	)
	return { tenant, migrations: yield* MigrationService }
})

/** A refused report as the agent reads it. */
const refusals = (tool: string, parameter: string) => ({
	"@maple/http/errors/MigrationInvalidError": (error: MigrationInvalidError) =>
		Effect.fail(
			new McpInvalidInputError({
				message: `${tool}: ${error.message} Nothing was changed.`,
				parameter,
			}),
		),
	"@maple/http/errors/MigrationNotFoundError": (_: MigrationNotFoundError) =>
		Effect.fail(
			new McpInvalidInputError({
				message: `${tool}: no migration is open. Call get_migration to see why.`,
			}),
		),
	"@maple/http/errors/MigrationUnavailableError": unavailable(tool),
})
const tooEarly = (tool: string) => (error: MigrationConflictError) =>
	Effect.fail(new McpInvalidInputError({ message: `${tool}: ${error.message}` }))

/** Runs a report and answers with what the agent does next. */
const report = Effect.fnUntraced(function* (
	tool: string,
	parameter: string,
	message: string | ((migration: V2Migration) => string),
	send: (
		migrations: MigrationService["Service"],
		orgId: CurrentMcpTenant["Service"]["orgId"],
	) => Effect.Effect<
		V2Migration,
		MigrationInvalidError | MigrationNotFoundError | MigrationUnavailableError
	>,
) {
	const { tenant, migrations } = yield* enabledMigrations(tool)
	const migration = yield* send(migrations, tenant.orgId).pipe(Effect.catchTags(refusals(tool, parameter)))
	return {
		message: typeof message === "string" ? message : message(migration),
		...positionOf(migration, migrations.pageUrl),
	}
})

const checkedItem = (item: V2MigrationItem) => ({
	tool: item.tool,
	kind: item.kind,
	sourceId: item.source_id,
	name: item.name,
	state: item.check_state,
	summary: item.check?.summary ?? null,
})

/** How the imported history compares, day by day. */
const dayTotals = (days: ReadonlyArray<V2MigrationDay>) => {
	const differing = Arr.filter(days, (day) => dayCheckOf(day) === "differs")
	return {
		matching: Arr.filter(days, (day) => dayCheckOf(day) === "matches").length,
		differing: differing.length,
		notCounted: Arr.filter(days, (day) => dayCheckOf(day) === "open").length,
		examples: Arr.map(Arr.take(differing, DAYS_SHOWN), (day) => ({
			tool: day.tool,
			signal: day.signal,
			day: day.day,
			sourceRecords: day.source_records,
			uploadedRecords: day.uploaded_records,
			importedRecords: day.imported_records,
			mapleRecords: day.maple_records,
		})),
	}
}

const shown = (value: number | null) => (value === null ? "none" : String(value))

const numbered = (lines: ReadonlyArray<string>) =>
	doc.text(
		Arr.join(
			Arr.map(lines, (line, index) => `${Num.increment(index)}. ${line}`),
			"\n",
		),
	)

const positionBlocks = (position: Position): ReadonlyArray<DocBlock> => [
	doc.text(
		position.nextStep === null
			? position.stands
			: `${position.stands} (Step: ${position.nextStep.step}, turn: ${position.nextStep.turn}.)`,
	),
	doc.heading("Do now"),
	numbered(position.doNow),
	...(position.waitingFor.length === 0
		? []
		: [doc.heading("Waiting for others"), doc.list(position.waitingFor)]),
	doc.text(`The person follows the migration at ${position.pageUrl}`),
]

const renderReport = (output: typeof MigrationReportOutput.Type) => ({
	title: "Migration",
	blocks: [doc.text(output.message), ...positionBlocks(output)],
})

/** For every tool here: a report overwrites the one before it, and none removes anything. */
const common = {
	hints: { readOnly: false, idempotent: true },
	scopeFamily: "migrations",
	permission: "integrations:manage",
	rejectUnknownKeys: true,
	// Names, notes and reasons that come from the old tools.
	untrustedOutput: true,
} as const

const OPEN_MIGRATION =
	"Acts on the organization's open migration to Maple and answers with what to do next. Sending the same again changes nothing."

export function registerMigrationTools(server: McpToolRegistrar) {
	server.define({
		...common,
		name: "get_migration",
		title: "Get Migration",
		description:
			"Where this organization's move from its current observability tools (Sentry, Datadog, Grafana or any other) to Maple stands, and exactly what you, the coding agent, do now. Work from it: call it first, do what it lists, report with the report_migration_* tools and link_migration_items, and call it again. It also says what waits for a person, what to tell them, and how far tools, services, history and dashboards, alerts, SLOs and monitors are. Calling it shows the person that you are at work.",
		parameters: Schema.Struct({
			agent: P.optionalText(
				`Your name as the person knows you, such as Claude Code, at most ${MIGRATION_NAME_MAX} characters. Send it with the first call`,
			),
		}),
		phrases: ["Reading the migration"],
		handler: Effect.fn("McpTool.getMigration")(function* (params) {
			const { tenant, migrations } = yield* enabledMigrations("get_migration")
			const { orgId } = tenant
			return yield* Effect.gen(function* () {
				const migration = yield* migrations.touch(orgId, { agent: params.agent }).pipe(
					// None is open: the last one says whether it is finished or stopped.
					Effect.catchTag("@maple/http/errors/MigrationNotFoundError", () =>
						migrations.current(orgId),
					),
				)
				const undecided =
					migration === null || migration.next_step.turn === "done"
						? []
						: yield* migrations
								.listItems(
									orgId,
									migration.id,
									{ state: "found" },
									{ limit: UNDECIDED_ITEMS_SHOWN, offset: 0 },
								)
								.pipe(
									Effect.catchTag("@maple/http/errors/MigrationNotFoundError", () =>
										Effect.succeed([]),
									),
								)
				const isChecking =
					migration?.next_step.step === "check" && migration.next_step.turn !== "wait"
				const toCheck = isChecking
					? yield* migrations.itemsToCheck(orgId, migration.id, ITEMS_TO_CHECK_SHOWN)
					: []
				return {
					...positionOf(migration, migrations.pageUrl),
					itemsToCheck: Arr.map(toCheck, checkedItem),
					counts: migration === null ? [] : migrationCounts(migration),
					undecidedItems: Arr.map(undecided, (item) => ({
						tool: item.tool,
						kind: item.kind,
						sourceId: item.source_id,
						name: item.name,
					})),
				}
			}).pipe(
				Effect.catchTag("@maple/http/errors/MigrationUnavailableError", unavailable("get_migration")),
			)
		}),
		render: (output) => ({
			title: "Migration",
			blocks: [
				...positionBlocks(output),
				...(output.counts.length === 0 ? [] : [doc.heading("So far"), doc.list(output.counts)]),
				...(output.undecidedItems.length === 0
					? []
					: [
							doc.heading(`Items not decided yet (at most ${UNDECIDED_ITEMS_SHOWN} are shown)`),
							doc.table(
								["Tool", "Kind", "Source id", "Name"],
								Arr.map(output.undecidedItems, (item) => [
									item.tool,
									item.kind,
									untrustedName(item.sourceId),
									untrustedName(item.name),
								]),
							),
						]),
				...(output.itemsToCheck.length === 0
					? []
					: [
							doc.heading(
								`Items not compared yet or different (at most ${ITEMS_TO_CHECK_SHOWN} are shown)`,
							),
							doc.table(
								["Tool", "Kind", "Source id", "Name", "Result"],
								Arr.map(output.itemsToCheck, (item) => [
									item.tool,
									item.kind,
									untrustedName(item.sourceId),
									untrustedName(item.name),
									item.summary === null ? "not compared yet" : untrustedText(item.summary),
								]),
							),
						]),
			],
		}),
	})

	server.define({
		...common,
		name: "update_migration",
		title: "Update Migration",
		description: `Pass on what the person decided in your chat, one of the two per call. scope: what moves. both, live (new data only, no import) or history (import only, no change to their code). They can change it until the import starts. import: pause holds back what is not imported yet, resume goes on, also after the import stopped. Only the person can start the import, on the migration page. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			scope: Schema.optional(Schema.NullOr(MigrationScope)).annotate({
				description: "What moves, as the person said",
			}),
			import: Schema.optional(Schema.NullOr(Schema.Literals(["pause", "resume"]))).annotate({
				description: "Only when the person asks for it, or resume once you solved why it stopped",
			}),
		}),
		phrases: ["Passing on your decision"],
		handler: Effect.fn("McpTool.updateMigration")(function* (params) {
			return yield* report(
				"update_migration",
				params.scope == null ? "import" : "scope",
				"Passed on.",
				(migrations, orgId) => migrations.reportDecision(orgId, params),
			)
		}),
		render: renderReport,
	})

	server.define({
		...common,
		name: "report_migration_tools",
		title: "Report Migration Tools",
		description: `Report the observability tools the code sends data to today. Report a tool as found when you see it in the code and as skipped when it stays out. The runner reports needs_access, reading and read by itself, don't send those while you use it. Send finished true with the last one. Maple has adapters for ${Arr.join(READY_MIGRATION_TOOLS, ", ")}; you write one for any other tool. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			tools: P.json(
				Schema.Array(MigrationToolReport),
				`The tools that are new or changed, at most ${MIGRATION_TOOLS_MAX} per migration. [] when only \`finished\` changes`,
			),
			finished: P.optionalFlag("true once every tool is read or skipped and none is missing"),
		}),
		phrases: ["Reporting the tools found"],
		handler: Effect.fn("McpTool.reportMigrationTools")(function* (params) {
			return yield* report(
				"report_migration_tools",
				"tools",
				// The states Maple keeps: a tool that was read stays read.
				({ tools }) =>
					params.tools.length === 0
						? "Reported no further tools."
						: `Reported ${Arr.join(
								Arr.map(params.tools, ({ tool, name, state }) => {
									const kept = Arr.findFirst(tools, ({ id }) => id === tool)
									return `${name} as ${Option.isSome(kept) ? kept.value.state : state}`
								}),
								", ",
							)}.`,
				(migrations, orgId) =>
					migrations.reportTools(orgId, {
						tools: params.tools,
						finished: params.finished ?? false,
					}),
			)
		}),
		render: renderReport,
	})

	server.define({
		...common,
		name: "report_migration_services",
		title: "Report Migration Services",
		description: `Report the services that move to Maple: the service.name each sends under, what it runs on, which repository it is in and which tools it sends to today. Maple watches each for its first live data and ends its history import there, so the name must be the one it really sends. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			services: P.json(
				Schema.Array(MigrationServiceReport),
				`The services that are new or changed, at most ${MIGRATION_SERVICES_MAX} per migration`,
			),
		}),
		phrases: ["Reporting the services that move"],
		handler: Effect.fn("McpTool.reportMigrationServices")(function* (params) {
			return yield* report(
				"report_migration_services",
				"services",
				`Reported ${numberOf(params.services.length, "service")}.`,
				(migrations, orgId) => migrations.reportServices(orgId, params.services),
			)
		}),
		render: renderReport,
	})

	server.define({
		...common,
		name: "link_migration_items",
		title: "Link Migration Items",
		description: `Report the dashboards, alerts, SLOs, uptime monitors, issues and anything else the old tools hold (kind other, with kind_name), and what became of each. Make an item's equal first (create_dashboard, create_alert_rule with enabled false, manage_slo, manage_uptime_monitor), then link it here as created with its maple_id. Maple checks that it exists. Its tool must be reported before. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			items: P.json(
				Schema.Array(MigrationItemReport),
				`The items that are new or changed, at most ${MIGRATION_ITEMS_PER_REPORT} in one call`,
			),
		}),
		phrases: ["Linking what moved"],
		handler: Effect.fn("McpTool.linkMigrationItems")(function* (params) {
			return yield* report(
				"link_migration_items",
				"items",
				`Reported ${numberOf(params.items.length, "item")}.`,
				(migrations, orgId) => migrations.linkItems(orgId, params.items),
			)
		}),
		render: renderReport,
	})

	server.define({
		...common,
		name: "report_migration_pull_request",
		title: "Report Migration Pull Request",
		description: `Report a pull request of the migration: open right after you open it, then merged or closed as soon as you see it. Maple does not watch the repository, so without this report the migration waits. ${OPEN_MIGRATION}`,
		parameters: MigrationPullRequestReport,
		phrases: ["Reporting the pull request"],
		handler: Effect.fn("McpTool.reportMigrationPullRequest")(function* (params) {
			return yield* report(
				"report_migration_pull_request",
				"url",
				`Reported ${params.url} as ${params.state}.`,
				(migrations, orgId) => migrations.reportPullRequest(orgId, params),
			)
		}),
		render: renderReport,
	})

	server.define({
		...common,
		name: "report_migration_problem",
		title: "Report Migration Problem",
		description: `Report anything that went wrong or cost you time during the migration, also when you solved it: Maple improves its adapters and guide from it. Send blocking true, with a title, only when you can't go on without help: the person is then asked to act. Any later report that is not blocking clears it. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			...MigrationProblemReport.fields,
			// Flat values that some clients send as text.
			minutes: P.optionalNumber("Roughly how many minutes it cost"),
			blocking: P.optionalFlag(
				"true when you can't go on without help: the person is then asked to act",
			),
		}),
		phrases: ["Reporting a problem"],
		handler: Effect.fn("McpTool.reportMigrationProblem")(function* (params) {
			return yield* report(
				"report_migration_problem",
				"problem",
				params.blocking === true
					? "Reported. The person sees that you can't go on."
					: "Reported. Thank you.",
				(migrations, orgId) => migrations.reportProblem(orgId, params),
			)
		}),
		render: renderReport,
	})

	server.define({
		...common,
		name: "compare_migration_item",
		title: "Compare Migration Item",
		description: `Compare a dashboard, alert, SLO or monitor you made in Maple with its original, over the last ${MIGRATION_CHECK_DAYS} days, or as far back as both tools hold its data: the imported history and the live data together. An item whose data has no imported history has to wait for a day of live data; the answer says until when. Send what the old tool shows from \`from\` to \`to\`; Maple works out its own numbers for the same period and decides whether they match. ${MATCH_RULE} dashboard: one number per widget. A widget with one number: that number. A chart with one line: the total of the period when it counts something, else the average, also for a line worked out from other queries. A PromQL chart with one line: always the average of its points. A table or a chart with several lines: how many rows or lines, or null to only check that it runs. When \`from\` lies in the imported history, send the same for the last hour alone in \`expected_last_hour\`: it shows whether the live data is right. alert: fired, how often it fired (from warning to critical while open counts once), and last_value if you have it. slo: attainment in percent. monitor: interval_seconds, for a cron schedule the seconds between its next two runs. When it differs, repair the object in Maple and compare again; if the difference is right, say why in \`note\`. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			tool: MigrationItemReport.fields.tool,
			kind: Schema.Literals(["dashboard", "alert", "slo", "monitor"]).annotate({
				description: "The item's kind, as you linked it.",
			}),
			source_id: MigrationItemReport.fields.source_id.annotate({
				description: "The item's id in the old tool, as you linked it.",
			}),
			from: P.timestamp("Start of the compared period"),
			to: P.timestamp(
				`End of the compared period, at most ${COMPARE_DAYS_MAX} days later. The last full hour is best`,
			),
			expected: P.json(
				Schema.Array(MigrationExpectedValue),
				'What the old tool shows, such as [{"name":"Requests","value":1940000}]. Name every widget of a dashboard',
			),
			expected_last_hour: P.optionalJson(
				Schema.Array(MigrationExpectedValue),
				"dashboard: what the old tool shows for the last hour before `to` alone, with the same names. Needed when `from` lies in the imported history. Matches a bit less strictly",
			),
			note: MigrationComparisonNote,
		}),
		phrases: ["Comparing Maple with the old tool"],
		handler: Effect.fn("McpTool.compareMigrationItem")(function* (params) {
			const TOOL = "compare_migration_item"
			const { tenant, migrations } = yield* enabledMigrations(TOOL)
			if (!Policy.can(tenant.permissions, "telemetry:read")) {
				return yield* new McpAuthInvalidError({
					message: `${TOOL}: ${Policy.denialFor("telemetry:read").message}`,
				})
			}
			const period = {
				fromMs: parseWarehouseDateTime(params.from),
				toMs: parseWarehouseDateTime(params.to),
			}
			const length = Num.subtract(period.toMs, period.fromMs)
			if (length <= 0 || length > Num.multiply(COMPARE_DAYS_MAX, MIGRATION_DAY_MS)) {
				return yield* new McpInvalidInputError({
					message: `${TOOL}: \`to\` has to be after \`from\` and at most ${COMPARE_DAYS_MAX} days later.`,
					parameter: "to",
				})
			}
			if (period.toMs > (yield* Clock.currentTimeMillis)) {
				return yield* new McpInvalidInputError({
					message: `${TOOL}: \`to\` is in the future. Compare a period that is over.`,
					parameter: "to",
				})
			}
			const refused = {
				...refusals(TOOL, "source_id"),
				"@maple/http/errors/MigrationConflictError": tooEarly(TOOL),
			}
			const found = yield* migrations
				.itemToCheck(tenant.orgId, {
					tool: params.tool,
					kind: params.kind,
					sourceId: params.source_id,
				})
				.pipe(Effect.catchTags(refused))
			const parts = yield* compareItem(found, {
				period,
				expected: params.expected,
				expectedLastHour: params.expected_last_hour,
				periodToCheck: (signals) =>
					migrations
						.periodToCheck(tenant.orgId, found, { ...period, signals })
						.pipe(Effect.catchTags(refused)),
			})
			const { migration, item } = yield* migrations
				.recordComparison(tenant.orgId, {
					itemId: found.id,
					mapleId: found.mapleId,
					...period,
					parts,
					note: params.note,
				})
				.pipe(Effect.catchTags(refused))
			const isDifferent = item.check_state === "differs"
			return {
				message: `${untrustedText(item.name)} ${
					item.check_state === "matches"
						? "matches its original"
						: isDifferent
							? "differs from its original"
							: "differs as before, and the person accepted that"
				}. ${untrustedText(item.check?.summary ?? "")}. ${MATCH_RULE}`,
				item: { ...checkedItem(item), mapleUrl: item.maple_url },
				from: isoTimestamp(period.fromMs),
				to: isoTimestamp(period.toMs),
				parts,
				likelyCauses: isDifferent ? LIKELY_CAUSES : [],
				...positionOf(migration, migrations.pageUrl),
			}
		}),
		render: (output) => ({
			title: "Comparison",
			blocks: [
				doc.text(output.message),
				doc.text(`From ${output.from} to ${output.to}`),
				doc.table(
					["Part", "Old tool", "Maple", "Unit", "Match", "Note"],
					Arr.map(output.parts, (part) => [
						untrustedName(part.name),
						shown(part.expected),
						shown(part.actual),
						part.unit ?? "",
						part.matches ? "yes" : "no",
						part.note === null ? "" : untrustedText(part.note),
					]),
				),
				...(output.likelyCauses.length === 0
					? []
					: [doc.heading("Look for the cause in this order"), numbered(output.likelyCauses)]),
				...positionBlocks(output),
			],
		}),
	})

	server.define({
		...common,
		name: "finish_migration_check",
		title: "Finish Migration Check",
		description: `Say that you have compared everything you made in Maple with its original. Refused while a dashboard, alert, SLO or monitor is not compared yet. What still differs stays with the person, who can accept it. The answer also says for each day of imported history whether all of it was sent and is in Maple. ${OPEN_MIGRATION}`,
		parameters: Schema.Struct({
			summary: MigrationCheckSummary,
		}),
		phrases: ["Finishing the check"],
		handler: Effect.fn("McpTool.finishMigrationCheck")(function* (params) {
			const TOOL = "finish_migration_check"
			const { tenant, migrations } = yield* enabledMigrations(TOOL)
			return yield* Effect.gen(function* () {
				const migration = yield* migrations.finishCheck(tenant.orgId, { summary: params.summary })
				const listed = yield* migrations.listDays(tenant.orgId, migration.id, {})
				const days = dayTotals(listed)
				const items = checkTotals(migration)
				return {
					message: `The check is finished. Items: ${items.matches} match, ${items.differs} differ, ${items.accepted} accepted. Days of history: ${days.matching} match, ${days.differing} differ, ${days.notCounted} not counted yet.`,
					items,
					days,
					...positionOf(migration, migrations.pageUrl),
				}
			}).pipe(
				Effect.catchTags({
					...refusals(TOOL, "summary"),
					"@maple/http/errors/MigrationConflictError": tooEarly(TOOL),
				}),
			)
		}),
		render: (output) => ({
			title: "Check finished",
			blocks: [
				doc.text(output.message),
				...(output.days.examples.length === 0
					? []
					: [
							doc.heading(`Days that differ (at most ${DAYS_SHOWN} are shown)`),
							doc.table(
								["Tool", "Signal", "Day", "In the old tool", "Sent", "Imported", "In Maple"],
								Arr.map(output.days.examples, (day) => [
									day.tool,
									day.signal,
									day.day,
									shown(day.sourceRecords),
									shown(day.uploadedRecords),
									shown(day.importedRecords),
									shown(day.mapleRecords),
								]),
							),
						]),
				...positionBlocks(output),
			],
		}),
	})
}
