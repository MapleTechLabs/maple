import { ComplianceFrameworkId } from "@maple/domain/compliance"
import { Clock, Effect, Result, Schema, String as Str } from "effect"
import { Command } from "foldkit"
import { settled, settleTo } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { saveFile } from "../../kit/save-file"
import { Message } from "./model"

// Compliance's reads on the api Worker. Names start with `SecurityApi` so the lab drops them.

export const FetchSummary = Command.define("SecurityApiComplianceSummary", {
	args: { key: Schema.String },
	messages: [Message.CompletedFetchSummary],
	execute: ({ key }) =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.compliance.summary()).pipe(
			settleTo((result) => Message.CompletedFetchSummary({ key, result })),
		),
})

export const FetchControls = Command.define("SecurityApiComplianceControls", {
	args: { key: Schema.String, framework: ComplianceFrameworkId },
	messages: [Message.CompletedFetchControls],
	execute: ({ key, framework }) =>
		Effect.flatMap(MapleInternalApiClient, (api) =>
			api.compliance.controls({ query: { framework } }),
		).pipe(settleTo((result) => Message.CompletedFetchControls({ key, result }))),
})

/** `maple-soc2-readiness-2026-12-01.csv`: the framework and the day, so exports sort by date. */
export const exportFileName = (framework: ComplianceFrameworkId, nowMs: number): string =>
	`maple-${framework}-readiness-${Str.slice(0, 10)(new Date(nowMs).toISOString())}.csv`

export const ExportCsv = Command.define("SecurityApiComplianceExport", {
	args: { framework: ComplianceFrameworkId },
	messages: [Message.CompletedExport],
	execute: ({ framework }) =>
		Effect.flatMap(MapleInternalApiClient, (api) =>
			api.compliance.exportCsv({ query: { framework } }),
		).pipe(
			Effect.flatMap((csv) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					saveFile(exportFileName(framework, nowMs), csv, "text/csv"),
				),
			),
			settled,
			Effect.map((result) => Message.CompletedExport({ isSaved: Result.isSuccess(result) })),
		),
})
