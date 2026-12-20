import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Redacted, Array as Arr, Record as Rec } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import {
	FAKE_PLANETSCALE_ACCESS_TOKEN,
	FAKE_PLANETSCALE_API_URL,
	FAKE_PLANETSCALE_ORGANIZATION,
	type FakePlanetScale,
	fakeInvoice,
	fakeLineItem,
	fakePlanetScaleFetch,
	makeFakePlanetScale,
} from "./fake-planetscale"
import { listInvoiceLineItems, listInvoices, type PlanetScaleInvoiceCredentials } from "./invoices-api"
import { readInvoicesOfWindow } from "./pull"

const BEARER = `Bearer ${FAKE_PLANETSCALE_ACCESS_TOKEN}`
const CREDENTIALS: PlanetScaleInvoiceCredentials = {
	apiBaseUrl: FAKE_PLANETSCALE_API_URL,
	organization: FAKE_PLANETSCALE_ORGANIZATION,
	accessToken: Redacted.make(FAKE_PLANETSCALE_ACCESS_TOKEN),
}

const MONTHS = ["2026-11", "2026-10", "2026-09", "2026-08", "2026-07", "2026-06"] as const
const NEXT_MONTH = ["2026-12", "2026-11", "2026-10", "2026-09", "2026-08", "2026-07"] as const
/** Six months newest first, the newest still open, each with one line. */
const SIX_MONTHS = Arr.map(MONTHS, (month, index) => fakeInvoice(month, NEXT_MONTH[index] ?? "", index > 0))
const ONE_LINE_EACH = Rec.fromEntries(Arr.map(SIX_MONTHS, (invoice) => [invoice.id, [fakeLineItem()]]))

const run = <A, E>(world: FakePlanetScale, effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
	effect.pipe(
		Effect.provide(
			FetchHttpClient.layer.pipe(
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakePlanetScaleFetch(world))),
			),
		),
	)

const withClient = <A, E>(use: (httpClient: HttpClient.HttpClient) => Effect.Effect<A, E>) =>
	Effect.flatMap(HttpClient.HttpClient, use)

describe("PlanetScale invoice API", () => {
	it.effect("lists invoices with the authorization its caller holds, on the API host it is given", () =>
		Effect.gen(function* () {
			{
				const world = makeFakePlanetScale({ invoices: SIX_MONTHS })
				yield* run(
					world,
					Effect.gen(function* () {
						const invoices = yield* withClient((httpClient) =>
							listInvoices(httpClient, CREDENTIALS),
						)
						assert.deepStrictEqual(
							Arr.map(invoices, (invoice) => invoice.id),
							Arr.map(SIX_MONTHS, (invoice) => invoice.id),
						)
						assert.deepStrictEqual(world.urls, [
							"/v1/organizations/acme/invoices?page=1&per_page=50",
						])
						assert.deepStrictEqual(world.authorizations, [BEARER])
					}),
				)
			}
			{
				// reads every page of an invoice's line items
				const lines = Arr.makeBy(5, (index) =>
					fakeLineItem({ id: `line_${index}`, subtotal: `${index + 1}.50` }),
				)
				const world = makeFakePlanetScale({
					invoices: SIX_MONTHS,
					lineItems: { "inv_2026-10": lines },
					maxPerPage: 2,
				})
				yield* run(
					world,
					Effect.gen(function* () {
						const read = yield* withClient((httpClient) =>
							listInvoiceLineItems(httpClient, CREDENTIALS, "inv_2026-10"),
						)
						assert.deepStrictEqual(
							Arr.map(read, (line) => line.subtotal),
							[1.5, 2.5, 3.5, 4.5, 5.5],
						)
						assert.deepStrictEqual(world.urls, [
							"/v1/organizations/acme/invoices/inv_2026-10/line-items?page=1&per_page=100",
							"/v1/organizations/acme/invoices/inv_2026-10/line-items?page=2&per_page=100",
							"/v1/organizations/acme/invoices/inv_2026-10/line-items?page=3&per_page=100",
						])
					}),
				)
			}
			{
				// reads a window's invoices once each, and lists no further back than the window
				const world = makeFakePlanetScale({
					invoices: SIX_MONTHS,
					lineItems: ONE_LINE_EACH,
					maxPerPage: 2,
				})
				yield* run(
					world,
					Effect.gen(function* () {
						const read = yield* withClient((httpClient) =>
							readInvoicesOfWindow(httpClient, CREDENTIALS, {
								startDay: "2026-09-20",
								endDay: "2026-10-03",
							}),
						)
						assert.deepStrictEqual(
							Arr.map(read, ({ invoice, lineItems }) => [invoice.id, lineItems.length]),
							[
								["inv_2026-10", 1],
								["inv_2026-09", 1],
							],
						)
						// Listing stops at the page that holds August, wholly before the window. November bills
						// no day of the window and is not read.
						assert.deepStrictEqual(world.urls, [
							"/v1/organizations/acme/invoices?page=1&per_page=50",
							"/v1/organizations/acme/invoices?page=2&per_page=50",
							"/v1/organizations/acme/invoices/inv_2026-10/line-items?page=1&per_page=100",
							"/v1/organizations/acme/invoices/inv_2026-09/line-items?page=1&per_page=100",
						])
					}),
				)
			}
			{
				// reads nothing for a window older than the first invoice
				const world = makeFakePlanetScale({ invoices: SIX_MONTHS, lineItems: ONE_LINE_EACH })
				yield* run(
					world,
					Effect.gen(function* () {
						const read = yield* withClient((httpClient) =>
							readInvoicesOfWindow(httpClient, CREDENTIALS, {
								startDay: "2026-04-01",
								endDay: "2026-04-30",
							}),
						)
						assert.deepStrictEqual([read.length, world.urls.length], [0, 1])
					}),
				)
			}
			{
				// names why PlanetScale refused, by status
				const world = makeFakePlanetScale({ invoices: SIX_MONTHS })
				yield* run(
					world,
					Effect.gen(function* () {
						const reasons = yield* Effect.forEach([401, 403, 404, 429, 502, 302], (status) =>
							Effect.gen(function* () {
								world.invoicesStatus = status
								const error = yield* Effect.flip(
									withClient((httpClient) => listInvoices(httpClient, CREDENTIALS)),
								)
								return [error.reason, error.status]
							}),
						)
						assert.deepStrictEqual(reasons, [
							["unauthorized", 401],
							["forbidden", 403],
							["not_found", 404],
							["rate_limited", 429],
							["upstream", 502],
							// A redirect is not followed: the token goes to no other host.
							["upstream", 302],
						])
						assert.deepStrictEqual(Arr.dedupe(world.redirects), ["manual"])
					}),
				)
			}
		}),
	)

	it.effect(
		"answers not found for another organization, and unauthorized for a token PlanetScale does not know",
		() =>
			Effect.gen(function* () {
				{
					const world = makeFakePlanetScale({ invoices: SIX_MONTHS })
					yield* run(
						world,
						Effect.gen(function* () {
							const reasons = yield* Effect.forEach(
								[
									{ ...CREDENTIALS, organization: "someone-else" },
									{ ...CREDENTIALS, accessToken: Redacted.make("wrong") },
								],
								(credentials) =>
									Effect.flip(
										withClient((httpClient) => listInvoices(httpClient, credentials)),
									).pipe(Effect.map((error) => error.reason)),
							)
							assert.deepStrictEqual(reasons, ["not_found", "unauthorized"])
						}),
					)
				}
				{
					// reports a request that never reached PlanetScale without repeating what it sent
					const world = makeFakePlanetScale({
						invoices: SIX_MONTHS,
						networkError: `connect failed for ${BEARER}`,
					})
					yield* run(
						world,
						Effect.gen(function* () {
							const error = yield* Effect.flip(
								withClient((httpClient) => listInvoices(httpClient, CREDENTIALS)),
							)
							assert.deepStrictEqual(
								[error.reason, error.status, error.message],
								["upstream", 0, "PlanetScale did not answer the invoices request."],
							)
						}),
					)
				}
				{
					// fails an answer it cannot read as invalid
					const world = makeFakePlanetScale({ invoices: "<html>maintenance</html>" })
					yield* run(
						world,
						Effect.gen(function* () {
							const list = withClient((httpClient) => listInvoices(httpClient, CREDENTIALS))
							assert.strictEqual((yield* Effect.flip(list)).reason, "invalid_response")
							// JSON, but no invoice: the period is not a time.
							world.invoices = [
								{ ...fakeInvoice("2026-10", "2026-11"), billing_period_end: "soon" },
							]
							assert.strictEqual((yield* Effect.flip(list)).reason, "invalid_response")
							world.invoices = SIX_MONTHS
							const lines = withClient((httpClient) =>
								listInvoiceLineItems(httpClient, CREDENTIALS, "inv_2026-10"),
							)
							// An amount that is no number, and a blank one, which read as a number would be zero.
							const reasons = yield* Effect.forEach(
								["a lot", "1,234.50", "", " "],
								(subtotal) =>
									Effect.gen(function* () {
										world.lineItems = { "inv_2026-10": [fakeLineItem({ subtotal })] }
										return (yield* Effect.flip(lines)).reason
									}),
							)
							assert.deepStrictEqual(reasons, Arr.replicate("invalid_response", 4))
						}),
					)
				}
				{
					// refuses an invoice with more line items than a read takes, and returns no part of it
					const world = makeFakePlanetScale({
						lineItems: {
							"inv_2026-10": Arr.makeBy(51, (index) => fakeLineItem({ id: `line_${index}` })),
						},
						maxPerPage: 1,
					})
					yield* run(
						world,
						Effect.gen(function* () {
							const error = yield* Effect.flip(
								withClient((httpClient) =>
									listInvoiceLineItems(httpClient, CREDENTIALS, "inv_2026-10"),
								),
							)
							assert.deepStrictEqual([error.reason, world.urls.length], ["too_large", 50])
						}),
					)
				}
			}),
	)
})
