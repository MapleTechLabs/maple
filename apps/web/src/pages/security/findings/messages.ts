/** All findings' Model, messages and writes (Effect UI), as `page/security/findings/model`. */
import {
	SecurityFindingLinearIssueRequest,
	SecurityFindingOwner,
	SecurityFindingPolicy,
	SecurityFindingTicket,
	SecurityFindingTicketUnlinkRequest,
	SecurityFindingTicketUnlinkResponse,
	SecurityFindingTrackingRequest,
	SecurityFindingTrackingResponse,
} from "@maple/domain/http"
import { SecurityAreaLiteral } from "@maple/domain/security-findings"
import { Command, UiSchema } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Duration, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import {
	SecurityFindingPolicyTag,
	SecurityFindingsListTag,
	SecurityFindingsSideTag,
} from "../../../queries/security-findings"

/** The filters a select sets; the search is typed and applied on Enter. */
export const SelectFilter = Schema.Literals(["source", "severity", "status", "owner", "overdue"])
export type SelectFilter = typeof SelectFilter.Type

/** What a write saved for a row, shown until the list reads it back. */
export const TrackingOverride = Schema.Struct({
	owner: Schema.NullOr(SecurityFindingOwner),
	/** The hand-set date; null follows the policy. */
	dueAt: Schema.NullOr(Schema.Finite),
})
export type TrackingOverride = typeof TrackingOverride.Type

/** The policy dialog's fields as typed. */
export const PolicyDraft = Schema.Struct({
	critical: Schema.String,
	high: Schema.String,
	medium: Schema.String,
	low: Schema.String,
	destinationIds: Schema.Array(Schema.String),
})
export type PolicyDraft = typeof PolicyDraft.Type

/** The severities a policy gives a deadline. */
export const DueSeverity = Schema.Literals(["critical", "high", "medium", "low"])
export type DueSeverity = typeof DueSeverity.Type

export const TicketTarget = Schema.Struct({
	source: SecurityAreaLiteral,
	findingKey: Schema.String,
	title: Schema.String,
})

export const FindingsModel = Schema.Struct({
	/** The search box as typed, against the applied search it was typed over; null shows the applied one. */
	searchDraft: Schema.NullOr(Schema.Struct({ text: Schema.String, over: Schema.String })),
	/** Writes made on this page, by row key, over what the list read. */
	overrides: Schema.Record(Schema.String, TrackingOverride),
	/** Days picked or being typed, by row, until they settle and save. */
	dueDrafts: Schema.Record(Schema.String, Schema.String),
	/** Rows with a write in flight. */
	saving: Schema.Array(Schema.String),
	isPolicyOpen: Schema.Boolean,
	policyDraft: Schema.NullOr(PolicyDraft),
	isSavingPolicy: Schema.Boolean,
	/** Issues filed (or null: unlinked) on this page, by row key, until the list reads them back. */
	tickets: Schema.Record(Schema.String, Schema.NullOr(SecurityFindingTicket)),
	/** The row key whose issue is being unlinked. */
	unlinkingKey: Schema.NullOr(Schema.String),
	isTicketOpen: Schema.Boolean,
	/** The finding the issue dialog files for. */
	ticketTarget: Schema.NullOr(TicketTarget),
	ticketTeamId: Schema.String,
	isCreatingTicket: Schema.Boolean,
	/** The team an issue was last filed in on this page: the one offered next. */
	lastTeamId: Schema.NullOr(Schema.String),
})
export type FindingsModel = typeof FindingsModel.Type

export const FindingsMessage = UiSchema.TaggedEnum({
	/** The list answered fresh: it carries this page's writes, so they stop shadowing it. */
	ReadList: {},
	ClickedRetry: {},
	ClickedLoadMore: {},
	ChangedFilter: { filter: SelectFilter, value: Schema.String },
	ChangedSearchText: { value: Schema.String },
	SubmittedSearch: {},
	ClearedSearch: {},
	ClickedClearFilters: {},
	/** `value`: a user id, or empty to unassign. */
	ChangedOwner: { source: SecurityAreaLiteral, findingKey: Schema.String, value: Schema.String },
	/** `value`: a `YYYY-MM-DD` day, or empty to follow the policy. */
	ChangedDueDate: { source: SecurityAreaLiteral, findingKey: Schema.String, value: Schema.String },
	/** The row's date held still; one typed over since is not `value` any more. */
	SettledDueDate: { source: SecurityAreaLiteral, findingKey: Schema.String, value: Schema.String },
	SucceededSetTracking: { rowKey: Schema.String, saved: SecurityFindingTrackingResponse },
	FailedSetTracking: { rowKey: Schema.String, failure: LoadFailure },
	ClickedEditPolicy: {},
	ClosedPolicy: {},
	ChangedPolicyDays: { severity: DueSeverity, value: Schema.String },
	ToggledOverdueDestination: { destinationId: Schema.String },
	SubmittedPolicy: {},
	SucceededSavePolicy: {},
	FailedSavePolicy: { failure: LoadFailure },
	ClickedCreateIssue: { source: SecurityAreaLiteral, findingKey: Schema.String, title: Schema.String },
	ClosedTicket: {},
	ChangedTicketTeam: { teamId: Schema.String },
	SubmittedTicket: {},
	SucceededCreateTicket: { rowKey: Schema.String, ticket: SecurityFindingTicket },
	FailedCreateTicket: { failure: LoadFailure },
	ClickedUnlinkIssue: { source: SecurityAreaLiteral, findingKey: Schema.String },
	SucceededUnlinkTicket: { rowKey: Schema.String, response: SecurityFindingTicketUnlinkResponse },
	FailedUnlinkTicket: { failure: LoadFailure },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type FindingsMessage = typeof FindingsMessage.Type

/** Try again: the list, the members, the policy and Linear, again. */
export class RetryFindings extends Command.Service<RetryFindings>()("securityFindings/Retry", {
	invalidates: () => [SecurityFindingsListTag, SecurityFindingsSideTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A date input reports a whole date after every digit, so typing "12" passes through "1". */
export const WaitDueDateSettle = Command.make(
	"securityFindings/WaitDueDateSettle",
	{ args: { source: SecurityAreaLiteral, findingKey: Schema.String, value: Schema.String } },
	(args) => Effect.as(Effect.sleep(Duration.seconds(1)), FindingsMessage.SettledDueDate(args)),
)

/** Sets a row's owner or due date; the row shows what was saved until the list reads it back. */
export class SetFindingTracking extends Command.Service<SetFindingTracking>()(
	"securityFindings/SetTracking",
	{
		args: { request: SecurityFindingTrackingRequest },
		success: SecurityFindingTrackingResponse,
		error: LoadFailure,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request }) =>
					client.securityFindings
						.setTracking({ payload: request })
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Saves the due-date policy: dates move on every row, so the list reads again. */
export class SaveFindingPolicy extends Command.Service<SaveFindingPolicy>()("securityFindings/SavePolicy", {
	args: { policy: SecurityFindingPolicy },
	success: SecurityFindingPolicy,
	error: LoadFailure,
	invalidates: () => [SecurityFindingsListTag, SecurityFindingPolicyTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ policy }) =>
					client.securityFindings
						.updatePolicy({ payload: policy })
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Files a Linear issue for one finding. */
export class CreateFindingIssue extends Command.Service<CreateFindingIssue>()(
	"securityFindings/CreateIssue",
	{
		args: { request: SecurityFindingLinearIssueRequest },
		success: SecurityFindingTicket,
		error: LoadFailure,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request }) =>
					client.securityFindings
						.createLinearIssue({ payload: request })
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Unlinks a finding's issue. */
export class UnlinkFindingIssue extends Command.Service<UnlinkFindingIssue>()(
	"securityFindings/UnlinkIssue",
	{
		args: { request: SecurityFindingTicketUnlinkRequest },
		success: SecurityFindingTicketUnlinkResponse,
		error: LoadFailure,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request }) =>
					client.securityFindings
						.unlinkTicket({ payload: request })
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}
