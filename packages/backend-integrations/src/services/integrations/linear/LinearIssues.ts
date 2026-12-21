/**
 * Linear issues for every Maple feature that files them (alert destinations, Security findings):
 * one GraphQL call with the org's token, its refusals sorted into reasons, and issue ids Maple
 * derives up front so a retry finds what its first attempt made instead of creating another.
 */
import { createHash } from "node:crypto"
import type {
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsRevokedError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
} from "@maple/domain/http"
import type { OrgId } from "@maple/primitives"
import { Array as Arr, Context, Effect, Layer, Schema, String as Str, Option } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import {
	LinearOAuthService,
	type LinearOAuthServiceApi,
} from "@maple/backend-integrations/oauth/LinearOAuthService"
import { isNotFound, linearGraphql, type LinearGraphqlError } from "./LinearGraphql"

/** A UUID v4-shaped id (Linear requires v4) derived from `parts`, so the same event always maps to it. */
export const linearEntityId = (...parts: ReadonlyArray<string>): string => {
	const hex = createHash("sha256").update(Arr.join(parts, "\u0000")).digest("hex")
	const variant = ((Number.parseInt(Str.slice(16, 17)(hex), 16) & 0x3) | 0x8).toString(16)
	return `${Str.slice(0, 8)(hex)}-${Str.slice(8, 12)(hex)}-4${Str.slice(13, 16)(hex)}-${variant}${Str.slice(17, 20)(hex)}-${Str.slice(20, 32)(hex)}`
}

export interface LinearOperation {
	readonly name: string
	readonly document: string
	readonly variables: Record<string, unknown>
}

export interface LinearRequestOptions {
	/** Null when the entity is gone (deleted, or never created). */
	readonly missingIsNull?: boolean
	/** Also null for FORBIDDEN: only reads, where a hidden entity is as good as gone. */
	readonly hiddenIsNull?: boolean
	/** Null when a create's caller-chosen id is taken. */
	readonly duplicateIsSuccess?: boolean
}

export const LINEAR_REFUSAL_REASONS = [
	"not_found",
	"forbidden",
	"usage_limit",
	"failed",
	"unexpected_payload",
] as const

/** Linear answered, but not with what the operation asked for. */
export class LinearRequestRefusal extends Schema.TaggedError<LinearRequestRefusal>()(
	"@maple/backend/integrations/LinearRequestRefusal",
	{
		message: Schema.String,
		reason: Schema.Literals(LINEAR_REFUSAL_REASONS),
		operationName: Schema.String,
	},
) {}

export type LinearAccessError =
	| IntegrationsNotConnectedError
	| IntegrationsRevokedError
	| IntegrationsUpstreamError
	| IntegrationsPersistenceError
	| IntegrationsValidationError

/** Linear's answer to a create whose caller-chosen id is taken. */
const isDuplicate = (error: LinearGraphqlError) =>
	/already exists|duplicate|unique constraint/i.test(error.message)

/** Linear refusing a create because the workspace is at its plan's issue limit. */
const isUsageLimit = (error: LinearGraphqlError) => /free issue limit|usage limit/i.test(error.message)

export type LinearRequest = <A>(
	orgId: OrgId,
	operation: LinearOperation,
	schema: Schema.Decoder<A>,
	options?: LinearRequestOptions,
) => Effect.Effect<A | null, LinearAccessError | LinearRequestRefusal>

/** One operation with the org's token, `data` decoded; null only where an option allows it. */
export const makeLinearRequest =
	(linearOAuth: LinearOAuthServiceApi, httpClient: HttpClient.HttpClient): LinearRequest =>
	(orgId, operation, schema, options = {}) =>
		Effect.gen(function* () {
			const refuse = (reason: LinearRequestRefusal["reason"], message: string) =>
				new LinearRequestRefusal({ reason, message, operationName: operation.name })
			const result = yield* linearOAuth.withAccessToken(orgId, (accessToken) =>
				linearGraphql(
					httpClient,
					accessToken,
					operation.name,
					operation.document,
					operation.variables,
				),
			)
			const forbidden = Arr.some(result.errors, (error) => error.code === "FORBIDDEN")
			if (
				(options.hiddenIsNull === true && forbidden) ||
				(options.missingIsNull === true && Arr.some(result.errors, isNotFound))
			) {
				return null
			}
			if (Arr.some(result.errors, isNotFound))
				return yield* refuse("not_found", `Linear could not find what ${operation.name} refers to`)
			if (forbidden) return yield* refuse("forbidden", "Maple has no access to this Linear team")
			if (options.duplicateIsSuccess === true && Arr.some(result.errors, isDuplicate)) return null
			if (Arr.some(result.errors, isUsageLimit))
				return yield* refuse("usage_limit", "The Linear workspace is at its plan's issue limit")
			if (result.errors.length > 0) {
				return yield* refuse(
					"failed",
					`Linear ${operation.name} failed: ${Arr.join(
						Arr.map(result.errors, (e) => e.message),
						"; ",
					)}`,
				)
			}
			return yield* Schema.decodeEffect(schema)(result.data).pipe(
				Effect.mapError(() =>
					refuse("unexpected_payload", `Linear ${operation.name} returned an unexpected payload`),
				),
			)
		}).pipe(
			Effect.withSpan("Linear.request", { attributes: { "maple.linear.operation": operation.name } }),
		)

const IssueSchema = Schema.Struct({
	issue: Schema.Struct({
		id: Schema.String,
		identifier: Schema.String,
		url: Schema.String,
		trashed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		state: Schema.Struct({ name: Schema.String, type: Schema.String }),
	}),
})

const IssueCreateSchema = Schema.Struct({
	issueCreate: Schema.Struct({
		success: Schema.Boolean,
		issue: Schema.NullOr(
			Schema.Struct({
				id: Schema.String,
				identifier: Schema.String,
				url: Schema.String,
				state: Schema.Struct({ name: Schema.String, type: Schema.String }),
			}),
		),
	}),
})

export interface LinearIssue {
	readonly id: string
	readonly identifier: string
	readonly url: string
	/** The workflow state's name ("In Progress") and type (`started`, `completed`...). */
	readonly stateName: string
	readonly stateType: string
}

export interface LinearIssueDraft {
	/** The id Maple picks, from `linearEntityId`, so a retry cannot file it twice. */
	readonly id: string
	readonly teamId: string
	readonly title: string
	readonly description: string
	/** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
	readonly priority: number
	/** `YYYY-MM-DD`. */
	readonly dueDate?: string | undefined
	/** A link shown on the issue; Linear keys it by URL, so a retry updates it in place. */
	readonly link?: { readonly url: string; readonly title: string; readonly subtitle?: string } | undefined
}

const MAPLE_ICON_URL = "https://maple.dev/logo512.png"

/** An issue read back: there, deleted (or trashed), or hidden from Maple's grant. */
export type LinearIssueRead =
	| { readonly _tag: "found"; readonly issue: LinearIssue }
	| { readonly _tag: "gone" }
	| { readonly _tag: "hidden" }

export interface LinearIssueServiceApi {
	readonly request: LinearRequest
	/** The issue, or null when it was deleted or Maple cannot see it. */
	readonly fetchIssue: (
		orgId: OrgId,
		issueId: string,
	) => Effect.Effect<LinearIssue | null, LinearAccessError | LinearRequestRefusal>
	/** Like `fetchIssue`, but tells a deleted issue from one Maple can no longer see. */
	readonly readIssue: (
		orgId: OrgId,
		issueId: string,
	) => Effect.Effect<LinearIssueRead, LinearAccessError | LinearRequestRefusal>
	/** Files the draft once: an issue already at its id is returned as it is. */
	readonly createIssue: (
		orgId: OrgId,
		draft: LinearIssueDraft,
	) => Effect.Effect<LinearIssue, LinearAccessError | LinearRequestRefusal>
}

export class LinearIssueService extends Context.Service<LinearIssueService, LinearIssueServiceApi>()(
	"@maple/backend/services/integrations/linear/LinearIssueService",
	{
		make: Effect.gen(function* () {
			const linearOAuth = yield* LinearOAuthService
			const httpClient = yield* HttpClient.HttpClient
			const request = makeLinearRequest(linearOAuth, httpClient)

			const issueState = (orgId: OrgId, issueId: string, hiddenIsNull: boolean) =>
				Effect.map(
					request(
						orgId,
						{
							name: "MapleIssueState",
							document:
								"query MapleIssueState($id: String!) { issue(id: $id) { id identifier url trashed state { name type } } }",
							variables: { id: issueId },
						},
						IssueSchema,
						{ missingIsNull: true, hiddenIsNull },
					),
					(result): LinearIssue | null =>
						result === null || result.issue.trashed === true
							? null
							: {
									id: result.issue.id,
									identifier: result.issue.identifier,
									url: result.issue.url,
									stateName: result.issue.state.name,
									stateType: result.issue.state.type,
								},
				)

			const fetchIssue = Effect.fn("LinearIssueService.fetchIssue")(function* (
				orgId: OrgId,
				issueId: string,
			) {
				return yield* issueState(orgId, issueId, true)
			})

			const readIssue = Effect.fn("LinearIssueService.readIssue")(function* (
				orgId: OrgId,
				issueId: string,
			) {
				return yield* issueState(orgId, issueId, false).pipe(
					Effect.map((issue): LinearIssueRead =>
						issue === null ? { _tag: "gone" } : { _tag: "found", issue },
					),
					Effect.catchIf(
						(error) =>
							error._tag === "@maple/backend/integrations/LinearRequestRefusal" &&
							error.reason === "forbidden",
						() => Effect.succeed<LinearIssueRead>({ _tag: "hidden" }),
					),
				)
			})

			const createIssue = Effect.fn("LinearIssueService.createIssue")(function* (
				orgId: OrgId,
				draft: LinearIssueDraft,
			) {
				const existing = yield* fetchIssue(orgId, draft.id)
				const created =
					existing ??
					(yield* request(
						orgId,
						{
							name: "MapleIssueCreate",
							document:
								"mutation MapleIssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url state { name type } } } }",
							variables: {
								input: {
									id: draft.id,
									teamId: draft.teamId,
									title: draft.title,
									description: draft.description,
									priority: draft.priority,
									...Option.match(Option.fromUndefinedOr(draft.dueDate), {
										onNone: () => undefined,
										onSome: (dueDate) => ({ dueDate }),
									}),
								},
							},
						},
						IssueCreateSchema,
						{ duplicateIsSuccess: true },
					).pipe(
						Effect.flatMap((result) => {
							const issue = result?.issueCreate.issue
							if (issue !== null && issue !== undefined)
								return Effect.succeed<LinearIssue | null>({
									id: issue.id,
									identifier: issue.identifier,
									url: issue.url,
									stateName: issue.state.name,
									stateType: issue.state.type,
								})
							// Taken: a concurrent attempt filed it first.
							return fetchIssue(orgId, draft.id)
						}),
					))
				if (created === null) {
					return yield* new LinearRequestRefusal({
						reason: "failed",
						message: "Linear did not return the created issue",
						operationName: "MapleIssueCreate",
					})
				}
				const link = draft.link
				if (link !== undefined) {
					yield* request(
						orgId,
						{
							name: "MapleIssueLink",
							document:
								"mutation MapleIssueLink($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }",
							variables: {
								input: {
									issueId: created.id,
									url: link.url,
									title: link.title,
									...Option.match(Option.fromUndefinedOr(link.subtitle), {
										onNone: () => undefined,
										onSome: (subtitle) => ({ subtitle }),
									}),
									iconUrl: MAPLE_ICON_URL,
								},
							},
						},
						Schema.Unknown,
					)
				}
				return created
			})

			return { request, fetchIssue, readIssue, createIssue } satisfies LinearIssueServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(LinearOAuthService.layer),
		Layer.provide(FetchHttpClient.layer),
	)
}
