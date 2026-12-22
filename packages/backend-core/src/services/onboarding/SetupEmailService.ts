import { agentSetupPrompt } from "@maple/domain/agent-setup-prompt"
import {
	SendSetupEmailResponse,
	SetupEmailAddressMissingError,
	SetupEmailUnavailableError,
} from "@maple/domain/http"
import { renderSetupGuide } from "@maple/email/setup-guide"
import { EdgeCacheService } from "@maple/cache"
import type { OrgId, UserId } from "@maple/primitives"
import { Context, Effect, Layer, Schema } from "effect"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { emailBrandOf, OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { EmailService } from "@maple/backend-platform/EmailService"
import { IngestSetupService } from "./IngestSetupService"

/** One email per person and org in this window: a second click answers as sent. */
const RESEND_AFTER_SECONDS = 600

const unavailable = () =>
	new SetupEmailUnavailableError({
		message: "The email could not be sent. Copy the link to this page instead.",
	})

/** Onboarding's "Email me the setup": the agent prompt and the setup link, for the computer the code is on. */
export class SetupEmailService extends Context.Service<
	SetupEmailService,
	{
		readonly send: (
			orgId: OrgId,
			userId: UserId,
			orgName: string,
		) => Effect.Effect<SendSetupEmailResponse, SetupEmailAddressMissingError | SetupEmailUnavailableError>
	}
>()("@maple/backend/services/SetupEmailService", {
	make: Effect.gen(function* () {
		const auth = yield* AuthService
		const email = yield* EmailService
		const cache = yield* EdgeCacheService
		const products = yield* OrgProductService
		const setup = yield* IngestSetupService

		const deliver = Effect.fn("SetupEmailService.deliver")(function* (
			orgId: OrgId,
			userId: UserId,
			orgName: string,
		) {
			// Only ever the caller's own verified address, so it cannot be used to mail anyone else.
			const to = yield* auth.getVerifiedPrimaryEmail(userId)
			if (to === null)
				return yield* new SetupEmailAddressMissingError({
					message:
						"We couldn't find a verified email address on your account. Copy the link to this page instead.",
				})
			const [links, ingest] = yield* Effect.all([products.links(orgId), setup.forOrg(orgId, userId)], {
				concurrency: "unbounded",
			}).pipe(
				Effect.tapError((error) =>
					Effect.logError("Setup email could not read the ingest key", error),
				),
				Effect.mapError(unavailable),
			)
			const html = renderSetupGuide({
				orgName,
				prompt: agentSetupPrompt(ingest.ingestEndpoint, ingest.publicIngestKey),
				setupUrl: `${links.baseUrl}/quick-start`,
				brand: emailBrandOf(links),
			})
			yield* email
				.send(
					to,
					`Finish setting up ${orgName}`,
					html,
					links.fromName === undefined ? {} : { fromName: links.fromName },
				)
				.pipe(
					Effect.tapError((error) => Effect.logWarning("Setup email was not sent", error)),
					Effect.mapError(unavailable),
				)
			return true
		})

		const send = Effect.fn("SetupEmailService.send")(function* (
			orgId: OrgId,
			userId: UserId,
			orgName: string,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const { hit } = yield* cache.getOrCompute(
				{
					bucket: "onboarding-setup-email",
					key: `${orgId}:${userId}`,
					ttlSeconds: RESEND_AFTER_SECONDS,
					schema: Schema.Boolean,
				},
				deliver(orgId, userId, orgName),
			)
			yield* Effect.annotateCurrentSpan({ "maple.onboarding.setup_email_new": !hit })
			return new SendSetupEmailResponse({ isNew: !hit })
		})

		return { send }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([EmailService.layer, IngestSetupService.layer, OrgProductService.layer]),
	)
}
