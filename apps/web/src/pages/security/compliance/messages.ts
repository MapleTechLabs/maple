// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Compliance page's messages, its export and its Try again. */
import { ComplianceFrameworkId } from "@maple/domain/compliance"
import { Command, UiSchema } from "effect/ui"
import { DateTime, Clock, Effect, Schema, String as Str } from "effect"
import { saveFile } from "../../../kit/save-file"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { ComplianceTag } from "../../../queries/security-compliance"

export const ComplianceMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedExport: {},
	CompletedExport: { isSaved: Schema.Boolean },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type ComplianceMessage = typeof ComplianceMessage.Type

/** `maple-soc2-readiness-2026-12-01.csv`: the framework and the day, so exports sort by date. */
export const exportFileName = (framework: ComplianceFrameworkId, nowMs: number): string =>
	`maple-${framework}-readiness-${Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(nowMs)))}.csv`

/** Try again: both reads go again. */
export class RetryCompliance extends Command.Service<RetryCompliance>()("securityCompliance/Retry", {
	invalidates: () => [ComplianceTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The framework's rows as CSV, handed to the viewer to save. */
export class ExportComplianceCsv extends Command.Service<ExportComplianceCsv>()("securityCompliance/Export", {
	args: { framework: ComplianceFrameworkId },
	success: ComplianceMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ framework }) =>
					client.compliance.exportCsv({ query: { framework } }).pipe(
						Effect.flatMap((csv) =>
							Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
								saveFile(exportFileName(framework, nowMs), csv, "text/csv"),
							),
						),
						Effect.match({
							onSuccess: () => ComplianceMessage.CompletedExport({ isSaved: true }),
							onFailure: () => ComplianceMessage.CompletedExport({ isSaved: false }),
						}),
					),
		),
	)
}
