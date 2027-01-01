/**
 * AWS access: Maple's OIDC token assumes a customer role through STS, unsigned, and the role reads
 * itself back through `@distilled.cloud/aws`. Every failure is folded into one {@link AwsApiError}
 * whose `kind` says what the connection check reports.
 */
import * as Logs from "@distilled.cloud/aws/cloudwatch-logs"
import * as Credentials from "@distilled.cloud/aws/Credentials"
import { UnknownAwsError } from "@distilled.cloud/aws/Errors"
import * as IAM from "@distilled.cloud/aws/iam"
import {
	Duration,
	Effect,
	Number as Num,
	Option,
	Redacted,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { AwsApiError } from "./errors"

const REQUEST_TIMEOUT = Duration.seconds(20)
// STS and IAM answer in us-east-1 for every commercial account.
const REGION = "us-east-1"
const STS_URL = "https://sts.amazonaws.com/"
// The shortest session AWS allows: a check needs seconds, and nothing keeps the credentials.
const SESSION_SECONDS = 900

export interface AwsRoleTarget {
	readonly roleArn: string
	readonly roleName: string
	readonly sessionName: string
}

export interface AwsRoleReport {
	/** The account of the session AWS handed out. */
	readonly accountId: string
	readonly tags: ReadonlyArray<{ readonly key: string; readonly value: string }>
	readonly attachedPolicyNames: ReadonlyArray<string>
}

/** A role Maple assumed: what `@distilled.cloud/aws` calls sign with, for the session's 15 minutes. */
export interface AwsRoleSession {
	/** The account of the session AWS handed out. */
	readonly accountId: string
	readonly credentials: Credentials.Credentials["Service"]
}

// STS answers these when it cannot verify Maple's token: on Maple's side, not the customer's.
// `IDPCommunicationError` (STS could not fetch the JWKS) is left out: usually brief, it is `upstream`.
const MAPLE_TOKEN_CODES = new Set(["InvalidIdentityToken", "ExpiredTokenException"])
// IAM answers these to a session it does not accept.
const SESSION_CODES = new Set([
	"InvalidClientTokenId",
	"SignatureDoesNotMatch",
	"UnrecognizedClientException",
])
const THROTTLE_CODES = new Set(["Throttling", "ThrottlingException", "RequestLimitExceeded"])

/** What STS answers `AssumeRoleWithWebIdentity` with, when asked for JSON. */
const StsAnswer = Schema.Union([
	Schema.Struct({
		AssumeRoleWithWebIdentityResponse: Schema.Struct({
			AssumeRoleWithWebIdentityResult: Schema.Struct({
				Credentials: Schema.Struct({
					AccessKeyId: Schema.String,
					SecretAccessKey: Schema.String,
					SessionToken: Schema.String,
				}),
				AssumedRoleUser: Schema.Struct({ Arn: Schema.String }),
			}),
		}),
	}),
	Schema.Struct({
		Error: Schema.Struct({ Code: Schema.String, Message: Schema.optionalKey(Schema.String) }),
	}),
])
const decodeStsAnswer = Schema.decodeUnknownEffect(StsAnswer)

/**
 * A rejected `AssumeRoleWithWebIdentity`. A missing OIDC provider, or one with a stale thumbprint
 * or without Maple's audience, is the customer's setup not being done; a token STS cannot verify
 * is Maple's.
 * The issuer is permanent: were `MAPLE_API_BASE_URL` to change, every account would answer "no
 * provider" and read as disconnected.
 */
const stsError = (code: string, detail: string | undefined): AwsApiError => {
	const message = `AssumeRoleWithWebIdentity: ${detail === undefined || detail === "" ? code : Str.slice(0, 300)(detail)}`
	if (THROTTLE_CODES.has(code)) return new AwsApiError({ message, kind: "throttled", code })
	const setupMissing =
		code === "InvalidIdentityToken" &&
		/no openid ?connect provider|audience|thumbprint/iu.test(detail ?? "")
	if (code === "AccessDenied" || code === "IDPRejectedClaim" || setupMissing) {
		return new AwsApiError({ message, kind: "assume_denied", code })
	}
	if (MAPLE_TOKEN_CODES.has(code)) return new AwsApiError({ message, kind: "maple_identity", code })
	return new AwsApiError({ message, kind: "upstream", code })
}

const codeOf = (error: { readonly _tag: string }) =>
	error instanceof UnknownAwsError ? (error.code ?? error._tag) : error._tag

const messageOf = (error: unknown) =>
	typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
		? error.message
		: undefined

const toReadError =
	(what: string) =>
	(error: { readonly _tag: string }): AwsApiError => {
		const code = codeOf(error)
		const detail = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(messageOf(error)), Str.slice(0, 300)),
		)
		const message = detail === undefined || detail === "" ? `${what}: ${code}` : `${what}: ${detail}`
		if (THROTTLE_CODES.has(code)) return new AwsApiError({ message, kind: "throttled", code })
		if (SESSION_CODES.has(code)) return new AwsApiError({ message, kind: "upstream", code })
		if (code === "AccessDenied" || code === "AccessDeniedException" || code === "NoSuchEntityException") {
			return new AwsApiError({ message, kind: "read_denied", code })
		}
		return new AwsApiError({ message, kind: "upstream", code })
	}

/** What an operation signs with: fixed credentials, in the region STS and IAM answer in. */
const signWith = (credentials: {
	readonly accessKeyId: Redacted.Redacted
	readonly secretAccessKey: Redacted.Redacted
	readonly sessionToken?: Redacted.Redacted
}): Credentials.Credentials["Service"] =>
	Effect.succeed({
		accessKeyId: credentials.accessKeyId,
		secretAccessKey: credentials.secretAccessKey,
		sessionToken: credentials.sessionToken,
		region: REGION,
	})

const timedOut = (what: string) =>
	new AwsApiError({ message: `${what}: AWS did not answer in time`, kind: "upstream" })

const assumeWithToken = (
	httpClient: HttpClient.HttpClient,
	token: Redacted.Redacted,
	target: AwsRoleTarget,
) =>
	HttpClientRequest.post(STS_URL).pipe(
		HttpClientRequest.acceptJson,
		HttpClientRequest.bodyUrlParams({
			Action: "AssumeRoleWithWebIdentity",
			Version: "2011-06-15",
			RoleArn: target.roleArn,
			RoleSessionName: target.sessionName,
			WebIdentityToken: Redacted.value(token),
			DurationSeconds: String(SESSION_SECONDS),
		}),
		httpClient.execute,
		Effect.flatMap((response) => response.json),
		Effect.flatMap(decodeStsAnswer),
		Effect.timeoutOrElse({
			duration: REQUEST_TIMEOUT,
			orElse: () => Effect.fail(timedOut("AssumeRoleWithWebIdentity")),
		}),
		Effect.mapError((error) =>
			Schema.is(AwsApiError)(error)
				? error
				: new AwsApiError({
						message: `AssumeRoleWithWebIdentity: ${error.message}`,
						kind: "upstream",
					}),
		),
		Effect.flatMap((answer) =>
			"Error" in answer
				? Effect.fail(stsError(answer.Error.Code, answer.Error.Message))
				: Effect.succeed(answer.AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult),
		),
		// The connection check and the cost pull both assume the role here: one client span for STS.
		Effect.withSpan("AwsSts.AssumeRoleWithWebIdentity", {
			kind: "client",
			attributes: { "peer.service": "aws-sts" },
		}),
	)

/** Assumes `target` with Maple's token. The session signs in us-east-1 and is kept nowhere. */
export const assumeRole = (
	httpClient: HttpClient.HttpClient,
	token: Redacted.Redacted,
	target: AwsRoleTarget,
): Effect.Effect<AwsRoleSession, AwsApiError> =>
	Effect.map(assumeWithToken(httpClient, token, target), (assumed) => ({
		accountId: /^arn:aws:sts::([0-9]{12}):/u.exec(assumed.AssumedRoleUser.Arn)?.[1] ?? "",
		credentials: signWith({
			accessKeyId: Redacted.make(assumed.Credentials.AccessKeyId),
			secretAccessKey: Redacted.make(assumed.Credentials.SecretAccessKey),
			sessionToken: Redacted.make(assumed.Credentials.SessionToken),
		}),
	}))

/** One read as an assumed role, with its failure folded into an {@link AwsApiError}. */
const asRole = <A, E extends { readonly _tag: string }>(what: string, effect: Effect.Effect<A, E>) =>
	effect.pipe(
		Effect.timeoutOrElse({ duration: REQUEST_TIMEOUT, orElse: () => Effect.fail(timedOut(what)) }),
		Effect.mapError((error) => (Schema.is(AwsApiError)(error) ? error : toReadError(what)(error))),
	)

/**
 * Assumes `target` with Maple's token, then reads the role's tags and attached policies with the
 * session. Each read needs only the setup's self-read policy.
 */
export const checkRole = Effect.fn("AwsApi.checkRole")(function* (
	httpClient: HttpClient.HttpClient,
	token: Redacted.Redacted,
	target: AwsRoleTarget,
) {
	yield* Effect.annotateCurrentSpan({ "maple.aws.role_arn": target.roleArn })
	const { accountId, credentials: session } = yield* assumeRole(httpClient, token, target)
	const [role, attached] = yield* Effect.all(
		[
			asRole(
				"GetRole",
				IAM.getRole({ RoleName: target.roleName }).pipe(
					Effect.provideService(Credentials.Credentials, session),
					Effect.provideService(HttpClient.HttpClient, httpClient),
				),
			),
			asRole(
				"ListAttachedRolePolicies",
				IAM.listAttachedRolePolicies
					.items({ RoleName: target.roleName })
					.pipe(
						Stream.runCollect,
						Effect.provideService(Credentials.Credentials, session),
						Effect.provideService(HttpClient.HttpClient, httpClient),
					),
			),
		],
		// One at a time: a sweep runs several checks, and each fetch holds one of the Worker's connections.
		{ concurrency: 1 },
	)
	return {
		accountId,
		tags: Arr.map(role.Role.Tags ?? [], (tag) => ({ key: tag.Key, value: tag.Value })),
		attachedPolicyNames: Arr.flatMap(attached, (policy) =>
			policy.PolicyName === undefined ? [] : [policy.PolicyName],
		),
	} satisfies AwsRoleReport
})

export interface AwsLogEvent {
	readonly timestampMs: number
	readonly message: string
}

export interface AwsLogTail {
	/** Oldest first. */
	readonly events: ReadonlyArray<AwsLogEvent>
	/** The stream has older events than these. */
	readonly truncated: boolean
}

const LOG_LOOKAHEAD_TIMEOUT = Duration.seconds(3)

/**
 * The end of one log stream, at most `maxPages` pages of 1 MB. AWS pages backwards from the newest
 * event, and says it is at the start by handing back the token it was asked with.
 */
export const readLogTail = Effect.fn("AwsApi.readLogTail", { kind: "client" })(function* (
	httpClient: HttpClient.HttpClient,
	session: AwsRoleSession,
	target: { readonly region: string; readonly logGroup: string; readonly logStream: string },
	maxPages: number,
) {
	yield* Effect.annotateCurrentSpan({
		"peer.service": "aws-cloudwatch-logs",
		"cloud.region": target.region,
		"aws.log.group.names": target.logGroup,
	})
	const page = (token: string | undefined) =>
		asRole(
			"GetLogEvents",
			Logs.getLogEvents({
				region: target.region,
				logGroupName: target.logGroup,
				logStreamName: target.logStream,
				startFromHead: false,
				nextToken: token,
			}).pipe(
				Effect.provideService(Credentials.Credentials, session.credentials),
				Effect.provideService(HttpClient.HttpClient, httpClient),
			),
		)
	const read = (token: string | undefined) =>
		Effect.map(page(token), (answer) => ({
			events: answer.events ?? [],
			older: Option.filter(Option.fromUndefinedOr(answer.nextBackwardToken), (next) => next !== token),
		}))
	// None when it fails: the newer pages are kept, and the log counts as cut.
	const readOlder = (token: string) =>
		read(token).pipe(
			Effect.tapError((error) =>
				Effect.annotateCurrentSpan("maple.aws.log_older_page_error", error.code ?? error.kind),
			),
			Effect.option,
		)
	const newest = yield* read(undefined)
	const older = yield* Stream.paginate(newest.older, (next) =>
		Option.match(next, {
			onNone: () => Effect.succeed([[], Option.none()] as const),
			onSome: (token) =>
				Effect.map(
					readOlder(token),
					Option.match({
						onNone: () => [[], Option.none()] as const,
						onSome: (found) => [[found], Option.some(found.older)] as const,
					}),
				),
		}),
	).pipe(Stream.take(Num.decrement(maxPages)), Stream.runCollect)
	const pages = [newest, ...older]
	const events = Arr.flatMap(Arr.reverse(pages), (kept) =>
		Arr.flatMap(kept.events, (event) =>
			event.timestamp === undefined || event.message === undefined
				? []
				: [{ timestampMs: event.timestamp, message: event.message }],
		),
	)
	// Only reading on tells a longer log from one that ends right here. The kept pages do not wait
	// long for that.
	const truncated = yield* Option.match(
		Option.flatMap(Arr.last(pages), (last) => last.older),
		{
			onNone: () => Effect.succeed(false),
			onSome: (token) =>
				readOlder(token).pipe(
					Effect.timeoutOption(LOG_LOOKAHEAD_TIMEOUT),
					Effect.map((found) =>
						Option.match(Option.flatten(found), {
							onNone: () => true,
							onSome: ({ events, older }) => events.length > 0 || Option.isSome(older),
						}),
					),
				),
		},
	)
	yield* Effect.annotateCurrentSpan({
		"maple.aws.log_events": events.length,
		"maple.aws.log_truncated": truncated,
	})
	return { events, truncated } satisfies AwsLogTail
})
