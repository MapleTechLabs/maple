/** The dashboards list's writes: create, duplicate, export, import, delete and tags. */
import { Command } from "effect/ui"
import { Number as Num, Effect, Option, Schema } from "effect"
import { trackProduct } from "../../../data/analytics"
import {
	createPayload,
	downloadPortable,
	isGrafanaDashboardJson,
	isPersesDashboardJson,
	type PortableDashboard,
	parsePortable,
	toPortable,
} from "../model/kit/portable"
import {
	awaitTxid,
	DashboardConflictError,
	DashboardUnreadableError,
	deleteDashboard,
	errorMessageOf,
	mutateDashboard,
	readDocument,
} from "../model/kit/store"
import type { OrgCollections } from "../../../data/collections/org-collections"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { type CreatedDashboard, ListMessage, type WriteFailure } from "./messages"

const decodeImportJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

/** The picked import file could not be read. */
export class DashboardImportFileError extends Schema.TaggedError<DashboardImportFileError>()(
	"@maple/web/dashboards/DashboardImportFileError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/** A v2 error envelope for a refused request: invalid, missing or conflicting, not auth or outage. */
const isRefusalEnvelope = Schema.is(
	Schema.Struct({
		error: Schema.Struct({
			type: Schema.Literals(["invalid_request_error", "not_found_error", "conflict_error"]),
			message: Schema.String,
		}),
	}),
)

/** The refusal's own message (name taken, conflict), found anywhere down the `cause` chain. */
export const refusalMessageOf = (error: unknown, depth = 0): Option.Option<string> => {
	if (depth > 5 || typeof error !== "object" || error === null) return Option.none()
	if (isRefusalEnvelope(error)) return Option.some(error.error.message)
	return "cause" in error ? refusalMessageOf(error.cause, Num.increment(depth)) : Option.none()
}

/** The API refused this write (anywhere down the `cause` chain): the store itself is still healthy. */
export const isRejected = (error: unknown, depth = 0): boolean => {
	if (depth > 5 || typeof error !== "object" || error === null) return false
	if (
		Schema.is(DashboardUnreadableError)(error) ||
		Schema.is(DashboardConflictError)(error) ||
		isRefusalEnvelope(error)
	)
		return true
	return "cause" in error && isRejected(error.cause, Num.increment(depth))
}

export const writeFailureOf = (error: unknown): WriteFailure => ({
	message: Option.getOrElse(refusalMessageOf(error), () => errorMessageOf(error)),
	isRejected: isRejected(error),
})

/** Create, then wait for the txid on the shape stream; the new id. */
const createFromPortable = (orgId: string, portable: PortableDashboard) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const created = yield* client.dashboards.create({ payload: yield* createPayload(portable) })
		// Blank, imported or duplicated: every create is one `dashboard_created`.
		yield* trackProduct("dashboard_created", { widgets: portable.widgets.length })
		const sync = yield* awaitTxid(orgId, created.txid)
		const answer: CreatedDashboard = {
			id: created.id,
			name: created.name,
			importedFrom: null,
			warnings: [],
			stats: null,
			sync,
		}
		return answer
	})

type WriteServices = MapleApiV2Client | OrgCollections

/** Every write answers with one message; the API client and the org's collections are captured at construction. */
const withClient = <A>(
	run: (provide: <B, E>(effect: Effect.Effect<B, E, WriteServices>) => Effect.Effect<B, E>) => A,
) =>
	Effect.map(Effect.context<WriteServices>(), (context) =>
		run((effect) => Effect.provideContext(effect, context)),
	)

export class CreateDashboard extends Command.Service<CreateDashboard>()("dashboards/CreateDashboard", {
	args: { orgId: Schema.String },
	success: ListMessage,
}) {
	static readonly layer = this.toLayer(
		withClient(
			(provide) =>
				({ orgId }: { readonly orgId: string }) =>
					provide(
						createFromPortable(orgId, {
							name: "Untitled Dashboard",
							timeRange: { type: "relative", value: "12h" },
							widgets: [],
						}),
					).pipe(
						Effect.match({
							onSuccess: (created) =>
								ListMessage.SucceededCreate({
									id: created.id,
									...Option.match(Option.fromUndefinedOr(created.sync), {
										onNone: () => undefined,
										onSome: (sync) => ({ sync }),
									}),
								}),
							onFailure: (error) => ListMessage.FailedWrite({ failure: writeFailureOf(error) }),
						}),
					),
		),
	)
}

/** The dashboard's portable form re-imported as "<name> copy". */
export class DuplicateDashboard extends Command.Service<DuplicateDashboard>()(
	"dashboards/DuplicateDashboard",
	{
		args: { orgId: Schema.String, id: Schema.String },
		success: ListMessage,
	},
) {
	static readonly layer = this.toLayer(
		withClient(
			(provide) =>
				({ orgId, id }: { readonly orgId: string; readonly id: string }) =>
					provide(
						Effect.flatMap(readDocument(orgId, id), (document) =>
							createFromPortable(orgId, {
								...toPortable(document),
								name: `${document.name} copy`,
							}),
						),
					).pipe(
						Effect.match({
							onSuccess: (created) => ListMessage.SucceededDuplicate({ created }),
							onFailure: (error) => ListMessage.FailedWrite({ failure: writeFailureOf(error) }),
						}),
					),
		),
	)
}

/** Downloads the portable JSON. */
export class ExportDashboard extends Command.Service<ExportDashboard>()("dashboards/ExportDashboard", {
	args: { orgId: Schema.String, id: Schema.String },
	success: ListMessage,
}) {
	static readonly layer = this.toLayer(
		withClient(
			(provide) =>
				({ orgId, id }: { readonly orgId: string; readonly id: string }) =>
					provide(Effect.flatMap(readDocument(orgId, id), downloadPortable)).pipe(
						Effect.match({
							onFailure: (error) =>
								ListMessage.FailedExport({ message: errorMessageOf(error) }),
							onSuccess: () => ListMessage.ExportedDashboard(),
						}),
					),
		),
	)
}

/** A Perses or Grafana dashboard goes to its import endpoint, anything else must be portable. */
const importFile = (orgId: string, file: File) =>
	Effect.gen(function* () {
		const raw = yield* Effect.tryPromise({
			try: () => file.text(),
			catch: (cause) =>
				new DashboardImportFileError({ message: "Could not read the dashboard file", cause }),
		})
		const parsed = yield* decodeImportJson(raw)
		if (isPersesDashboardJson(parsed)) {
			const client = yield* MapleApiV2Client
			const imported = yield* client.dashboards.importPerses({ payload: { dashboard: parsed } })
			const sync = yield* awaitTxid(orgId, imported.dashboard.txid)
			const answer: CreatedDashboard = {
				id: imported.dashboard.id,
				name: imported.dashboard.name,
				importedFrom: "perses",
				warnings: imported.warnings,
				stats: null,
				sync,
			}
			return answer
		}
		if (isGrafanaDashboardJson(parsed)) {
			const client = yield* MapleApiV2Client
			const imported = yield* client.dashboards.importGrafana({ payload: { dashboard: parsed } })
			const sync = yield* awaitTxid(orgId, imported.dashboard.txid)
			const answer: CreatedDashboard = {
				id: imported.dashboard.id,
				name: imported.dashboard.name,
				importedFrom: "grafana",
				warnings: imported.warnings,
				stats: imported.stats,
				sync,
			}
			return answer
		}
		const portable = yield* parsePortable(parsed)
		return yield* createFromPortable(orgId, portable)
	})

export class ImportDashboard extends Command.Service<ImportDashboard>()("dashboards/ImportDashboard", {
	args: { orgId: Schema.String, file: Schema.instanceOf(File) },
	success: ListMessage,
}) {
	static readonly layer = this.toLayer(
		withClient(
			(provide) =>
				({ orgId, file }: { readonly orgId: string; readonly file: File }) =>
					provide(importFile(orgId, file)).pipe(
						Effect.match({
							onSuccess: (created) => ListMessage.SucceededImport({ created }),
							onFailure: (error) =>
								ListMessage.FailedImport({ message: errorMessageOf(error) }),
						}),
					),
		),
	)
}

export class DeleteListedDashboard extends Command.Service<DeleteListedDashboard>()(
	"dashboards/DeleteListedDashboard",
	{ args: { orgId: Schema.String, id: Schema.String }, success: ListMessage },
) {
	static readonly layer = this.toLayer(
		withClient(
			(provide) =>
				({ orgId, id }: { readonly orgId: string; readonly id: string }) =>
					provide(deleteDashboard(orgId, id)).pipe(
						Effect.match({
							onSuccess: (sync) => ListMessage.SucceededDelete({ sync }),
							onFailure: (error) =>
								ListMessage.FailedDelete({ failure: writeFailureOf(error) }),
						}),
					),
		),
	)
}

export class SaveDashboardTags extends Command.Service<SaveDashboardTags>()("dashboards/SaveDashboardTags", {
	args: { orgId: Schema.String, id: Schema.String, tags: Schema.Array(Schema.String) },
	success: ListMessage,
}) {
	static readonly layer = this.toLayer(
		withClient(
			(provide) =>
				({
					orgId,
					id,
					tags,
				}: {
					readonly orgId: string
					readonly id: string
					readonly tags: ReadonlyArray<string>
				}) =>
					provide(
						mutateDashboard(orgId, id, (document, nowIso) => ({
							...document,
							tags,
							updatedAt: nowIso,
						})),
					).pipe(
						Effect.match({
							onSuccess: (sync) => ListMessage.SucceededSaveTags({ sync }),
							onFailure: (error) => ListMessage.FailedWrite({ failure: writeFailureOf(error) }),
						}),
					),
		),
	)
}
