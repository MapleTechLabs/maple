import { assert, describe, it } from "@effect/vitest"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { OrgId, UserId } from "@maple/domain/http"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { EmailDeliveryError, EmailService } from "@maple/backend-platform/EmailService"
import { IngestSetupService } from "./IngestSetupService"
import { SetupEmailService } from "./SetupEmailService"

const orgId = Schema.decodeSync(OrgId)("org_setup_email")
const userId = Schema.decodeSync(UserId)("user_setup_email")

interface Sent {
	readonly to: string
	readonly subject: string
	readonly html: string
}

/** The service over a fake inbox; `failures` sends are refused first. */
const harness = (verifiedEmail: string | null, failures = 0) => {
	const sent: Array<Sent> = []
	let refusals = failures
	const layer = Layer.effect(SetupEmailService, SetupEmailService.make).pipe(
		Layer.provide([
			Layer.mock(AuthService)({ getVerifiedPrimaryEmail: () => Effect.succeed(verifiedEmail) }),
			Layer.succeed(EmailService, {
				isConfigured: true,
				send: (to, subject, html) =>
					Effect.suspend(() => {
						if (refusals > 0) {
							refusals -= 1
							return Effect.fail(new EmailDeliveryError({ message: "provider down" }))
						}
						sent.push({ to, subject, html })
						return Effect.void
					}),
			}),
			Layer.succeed(EdgeCacheService, makeEdgeCacheService(makeMemoryBackend())),
			Layer.mock(IngestSetupService)({
				forOrg: () =>
					Effect.succeed({
						ingestEndpoint: "https://ingest.eu.maple.test",
						publicIngestKey: "maple_pk_mail",
						dashboardUrl: "https://app.maple.test",
					}),
			}),
			OrgProductService.fixed(),
		]),
	)
	return { sent, layer }
}

const send = Effect.flatMap(SetupEmailService, (service) => service.send(orgId, userId, "Acme <Labs>"))

describe("SetupEmailService", () => {
	it.effect("mails the org's prompt and setup link to the caller's verified address, once", () => {
		const { sent, layer } = harness("ada@acme.test")
		return Effect.gen(function* () {
			assert.isTrue((yield* send).isNew)
			// A second click inside the window answers as sent without another email.
			assert.isFalse((yield* send).isNew)
			assert.deepStrictEqual(
				Arr.map(sent, ({ to, subject }) => ({ to, subject })),
				[{ to: "ada@acme.test", subject: "Finish setting up Acme <Labs>" }],
			)
			const html = sent[0]?.html ?? ""
			assert.include(html, "Public ingest key: maple_pk_mail")
			assert.include(html, "Ingest endpoint: https://ingest.eu.maple.test")
			assert.include(html, 'href="https://app.maple.test/quick-start"')
			assert.include(html, "Acme &lt;Labs&gt;")
			assert.notInclude(html, "Acme <Labs>")
		}).pipe(Effect.provide(layer))
	})

	it.effect("an account without a verified address is told so, and nothing is sent", () => {
		const { sent, layer } = harness(null)
		return Effect.gen(function* () {
			const error = yield* Effect.flip(send)
			assert.strictEqual(error._tag, "@maple/http/errors/SetupEmailAddressMissingError")
			assert.lengthOf(sent, 0)
		}).pipe(Effect.provide(layer))
	})

	it.effect("a refused send is not remembered as sent: the next click tries again", () => {
		const { sent, layer } = harness("ada@acme.test", 1)
		return Effect.gen(function* () {
			const error = yield* Effect.flip(send)
			assert.strictEqual(error._tag, "@maple/http/errors/SetupEmailUnavailableError")
			assert.isTrue((yield* send).isNew)
			assert.lengthOf(sent, 1)
		}).pipe(Effect.provide(layer))
	})
})
