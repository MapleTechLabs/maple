// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The finding page's model, messages and its one write (Effect UI), as `page/security/finding/model`. */
import {
	type SecurityAuditFinding,
	SecurityAuditFindingTriageResult,
	SecurityAuditFindingTriageStatus,
} from "@maple/domain/http"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Command, UiSchema } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Clock, Effect, Option, Schema, String as Str } from "effect"
import { updateFindingStatus } from "../kit/api"
import { MapleSecurityAuditClient } from "../../../../platform/api-clients"
import { SecurityFindingsTag, SecurityTargetsTag } from "../../../queries/security-code"

export const FindingModel = Schema.Struct({
	nowMs: Schema.Finite,
	/** The status someone picked; `null` shows the finding's own. */
	picked: Schema.NullOr(SecurityAuditFindingTriageStatus),
	/** The status control's keyboard position. */
	highlightedIndex: Schema.Finite,
	reason: Field.Model,
	isTriageSubmitted: Schema.Boolean,
	isSaving: Schema.Boolean,
})
export type FindingModel = typeof FindingModel.Type

export const FindingMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Finite },
	ClickedRetry: {},
	PickedTriage: { status: SecurityAuditFindingTriageStatus, index: Schema.Finite },
	MovedTriage: { index: Schema.Finite },
	CompletedFocusTriage: {},
	ChangedReason: { value: Schema.String },
	BlurredReason: {},
	SubmittedTriage: {},
	SucceededTriage: { triage: SecurityAuditFindingTriageResult },
	FailedTriage: { failure: LoadFailure },
	/** The context rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type FindingMessage = typeof FindingMessage.Type

export const ReadFindingClock = Command.make("securityFinding/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => FindingMessage.ReadClock({ nowMs })),
)

/** Try again: the target's findings and the targets read again. */
export class RetryFinding extends Command.Service<RetryFinding>()("securityFinding/Retry", {
	invalidates: () => [SecurityFindingsTag, SecurityTargetsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Records a person's triage with its reason; the findings read again. */
export class UpdateFindingStatus extends Command.Service<UpdateFindingStatus>()(
	"securityFinding/UpdateStatus",
	{
		args: {
			targetId: SecurityAuditTargetId,
			fingerprint: Schema.String,
			status: SecurityAuditFindingTriageStatus,
			reason: Schema.String,
		},
		success: SecurityAuditFindingTriageResult,
		error: LoadFailure,
		invalidates: () => [SecurityFindingsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleSecurityAuditClient,
			(client) =>
				({ targetId, fingerprint, status, reason }) =>
					Effect.flatMap(updateFindingStatus(targetId, fingerprint, status, reason), (result) =>
						Effect.fromResult(result),
					).pipe(Effect.provideService(MapleSecurityAuditClient, client)),
		),
	)
}

export const TRIAGE_STATUSES: ReadonlyArray<SecurityAuditFindingTriageStatus> = [
	"open",
	"dismissed",
	"accepted_risk",
]

/** `fixed` is the engine's; a person triages a fixed finding as if it were open. */
export const currentTriageOf = (finding: SecurityAuditFinding): SecurityAuditFindingTriageStatus =>
	finding.status === "fixed" ? "open" : finding.status

export const pickedTriageOf = (
	model: FindingModel,
	finding: SecurityAuditFinding,
): SecurityAuditFindingTriageStatus => model.picked ?? currentTriageOf(finding)

const REASON_MAX = 2000

export const reasonErrorOf = (reason: string): string | null =>
	Str.trim(reason) === ""
		? "A reason is required. It is recorded in the org audit log with your name."
		: Str.trim(reason).length > REASON_MAX
			? `Keep the reason under ${REASON_MAX} characters.`
			: null

/** The status at `index` of the control, if there is one. */
export const triageAt = (index: number): Option.Option<SecurityAuditFindingTriageStatus> =>
	Arr.get(TRIAGE_STATUSES, index)
