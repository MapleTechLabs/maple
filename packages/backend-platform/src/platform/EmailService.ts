import { Context, Duration, Effect, Layer, Option, Schema, String as Str } from "effect"
import { EmailSender } from "./bindings"
import { Env } from "./Env"

export class EmailDeliveryError extends Schema.TaggedError<EmailDeliveryError>()(
	"@maple/backend/platform/EmailDeliveryError",
	{
		message: Schema.String,
		/** True when retrying the same recipient cannot succeed (suppressed/bounced address or email disabled). */
		permanent: Schema.optionalKey(Schema.Boolean),
	},
) {}

const PERMANENT_EMAIL_REJECTION =
	/cannot send emails to this recipient|address has been suppressed|suppressed due to repeated bounces|reported your emails as spam/i

/** True when the provider rejected the recipient permanently rather than transiently. */
export const isPermanentEmailRejection = (message: string): boolean => PERMANENT_EMAIL_REJECTION.test(message)

export interface EmailSendOptions {
	/** The sender's display name (a product's); the address stays `EMAIL_FROM`'s. */
	readonly fromName?: string
	readonly replyTo?: string
	/** Extra MIME headers, e.g. `List-Unsubscribe`. */
	readonly headers?: Readonly<Record<string, string>>
}

export interface EmailServiceApi {
	readonly isConfigured: boolean
	readonly send: (
		to: string,
		subject: string,
		html: string,
		options?: EmailSendOptions,
	) => Effect.Effect<void, EmailDeliveryError>
}

const EMAIL_TIMEOUT = Duration.seconds(15)

/**
 * `EMAIL_FROM` (`Maple <notifications@…>` or a bare address) under another display name, quoted so
 * a comma or other special character in it stays one name (product names hold no quotes).
 */
export const senderWithName = (emailFrom: string, name: string): string => {
	const address = /<([^>]+)>/.exec(emailFrom)?.[1] ?? emailFrom
	return `"${name}" <${Str.trim(address)}>`
}

export class EmailService extends Context.Service<EmailService, EmailServiceApi>()(
	"@maple/backend/lib/EmailService",
	{
		make: Effect.gen(function* () {
			const env = yield* Env
			const fromEmail = env.EMAIL_FROM

			// The prd-only `send_email` binding, as the Worker's init bound it.
			const sender = yield* EmailSender

			// Real sends are production-only: non-prod stages share real user data
			// (branched DBs, Clerk members), so a live binding there would deliver
			// duplicate copies of every cron-driven email. The alchemy configs no
			// longer attach EMAIL outside prd; this guard covers any binding that
			// still reaches a non-prod worker (`alchemy dev`, manual deploys).
			const emailAllowed = env.MAPLE_ENVIRONMENT === "production"
			const isConfigured = Option.isSome(sender) && emailAllowed

			const send = Effect.fn("EmailService.send")(function* (
				to: string,
				subject: string,
				html: string,
				options?: EmailSendOptions,
			) {
				// PII: never stamp recipient/reply-to addresses on spans or logs
				yield* Effect.annotateCurrentSpan("maple.email.subject", subject)
				yield* Effect.annotateCurrentSpan("maple.email.provider", "cloudflare")

				if (Option.isNone(sender)) {
					return yield* new EmailDeliveryError({
						message: "Email not configured: EMAIL binding is missing",
						permanent: true,
					})
				}

				if (!emailAllowed) {
					return yield* new EmailDeliveryError({
						message: `Email suppressed: sends are disabled in ${env.MAPLE_ENVIRONMENT}`,
						permanent: true,
					})
				}

				const { fromName, ...sendOptions } = options ?? {}
				const from = fromName === undefined ? fromEmail : senderWithName(fromEmail, fromName)
				const result = yield* sender.value.send({ from, to, subject, html, ...sendOptions }).pipe(
					Effect.mapError(
						(error) =>
							new EmailDeliveryError({
								message: `Cloudflare Email send failed: ${error.message}`,
								...(isPermanentEmailRejection(error.message)
									? { permanent: true }
									: undefined),
							}),
					),
					Effect.timeoutOrElse({
						duration: EMAIL_TIMEOUT,
						orElse: () =>
							Effect.fail(
								new EmailDeliveryError({
									message: "Cloudflare Email send timed out after 15s",
								}),
							),
					}),
				)

				yield* Effect.annotateCurrentSpan("maple.email.message_id", result.messageId)
				yield* Effect.logInfo("Email sent successfully").pipe(
					Effect.annotateLogs({ subject, messageId: result.messageId }),
				)
			})

			return { isConfigured, send } satisfies EmailServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
