/** The four old tools as fakes, each with a few days of three services' data, up to and after their switch. */
import { Array as Arr, Number as Num, Schema } from "effect"
import * as Datadog from "../../apps/landing/src/__tests__/migrate/fake-datadog"
import * as Posthog from "../../apps/landing/src/__tests__/migrate/fake-posthog"
import * as Sentry from "../../apps/landing/src/__tests__/migrate/fake-sentry"
import * as Signoz from "../../apps/landing/src/__tests__/migrate/fake-signoz"
import { type AtEnd, serve } from "../../apps/landing/src/__tests__/migrate/kit"

const MINUTE = 60_000
const DAY = 86_400_000
const DAYS_BACK = 4
/** More than one file, and many batches of the import. */
const BUSY_LOGS = 52_000

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

export interface OldTools {
	/** What each tool's adapter reads from the environment. */
	readonly envs: ReadonlyMap<string, Readonly<Record<string, string>>>
	/** Names in the old tools and the service each belongs to. */
	readonly services: Readonly<Record<string, string>>
}

/** Every 40 minutes, and the seconds around the moment a service switches, where a mistake would show. */
const momentsOf = (now: number, liveAt: number) => {
	const from = Num.subtract(now, Num.multiply(DAYS_BACK, DAY))
	const regular = Arr.makeBy(
		Math.floor((now - from) / (40 * MINUTE)),
		(index) => from + index * 40 * MINUTE,
	)
	return Arr.map([...regular, liveAt - 1000, liveAt, liveAt + 1000], (at) => new Date(at))
}

const eventOf = (service: string, index: number) => {
	if (service === "checkout-api") return {}
	if (service === "mailer") return { event: "mail sent", properties: { $lib: "posthog-python" } }
	return {
		event: "$pageview",
		distinctId: "device-1",
		properties: {
			$lib: "web",
			$current_url: "https://shop.example/cart",
			$session_id: `session-${index % 9}`,
			$device_id: "device-1",
		},
	}
}

export const startOldTools = async (
	/** When each of the three services switches. */
	live: readonly [number, number, number],
	now: number,
	atEnd: AtEnd,
): Promise<OldTools> => {
	const services = [
		["checkout-api", live[0]],
		["storefront", live[1]],
		["mailer", live[2]],
	] as const
	/** One row for every moment of every service, each with its own number. */
	const rows = <A>(row: (at: Date, index: number, service: string) => A) => {
		let index = 0
		return Arr.flatMap(services, ([service, liveAt]) =>
			Arr.map(momentsOf(now, liveAt), (at) => row(at, ++index, service)),
		)
	}

	const sentry = Sentry.makeFakeSentry({
		errors: rows((at, index, project) => Sentry.errorRow(at, index, { project })),
		logs: rows((at, index, project) => ({ ...Sentry.logRow(at, index), project })),
		issues: [Sentry.issue("1"), Sentry.issue("2", { status: "resolved" })],
	})

	const busyDay = Math.floor(now / DAY - 3) * DAY
	const nanos = (at: Date) => BigInt(at.getTime()) * 1_000_000n
	const resourceOf = (service: string) =>
		toJson({ "service.name": service, "deployment.environment": "production" })
	const signoz = Signoz.makeFakeSignoz({
		logs: [
			...rows((at, index, service) =>
				Signoz.logRow(nanos(at) + 123n, index, { resources: resourceOf(service) }),
			),
			...Arr.makeBy(BUSY_LOGS, (index) =>
				Signoz.logRow(BigInt(busyDay + index * 1500) * 1_000_000n + 7n, 100_000 + index),
			),
		],
		spans: rows((at, index, service) =>
			Signoz.spanRow(nanos(at) + 123n, index, { resources: resourceOf(service) }),
		),
		series: [
			{
				metric: "jobs",
				temporality: "Delta",
				grows: true,
				points: Arr.map(momentsOf(now, live[0]), (at) => ({
					at: at.getTime(),
					value: 7,
				})),
			},
		],
	})

	const posthog = Posthog.makeFakePosthog({
		events: rows((at, index, service) => Posthog.event(index, at, eventOf(service, index))),
		logs: rows((at, index, service) => ({
			...Posthog.log(10_000 + index, at),
			resource_attributes: { "service.name": service, "deployment.environment": "production" },
		})),
		spans: rows((at, index, service) => ({
			...Posthog.span(index, at),
			service_name: service,
			resource_attributes: { "service.name": service },
		})),
		issues: [Posthog.issue("one")],
	})

	const datadog = Datadog.makeFakeDatadog({
		logs: rows((at, index, service) => Datadog.log(at, index, { service })),
		spans: rows((at, index, service) => Datadog.span(at, index, { service })),
		metrics: {
			"orders.created": {
				type: "rate",
				since: new Date(now - DAYS_BACK * DAY),
				series: Arr.map(services, ([service], index) => ({
					tags: [`service:${service}`, "env:production"],
					value: 3 + index,
				})),
			},
			"queue.size": {
				type: "gauge",
				since: new Date(now - DAYS_BACK * DAY),
				series: [{ tags: ["host:i-0123"], value: 12 }],
			},
		},
		issues: [{ id: "c1726a66", state: "OPEN", errors: [new Date(now - 2 * DAY)] }],
	})

	return {
		envs: new Map([
			[
				"sentry",
				{
					SENTRY_AUTH_TOKEN: Sentry.TOKEN,
					SENTRY_ORG: Sentry.ORG,
					SENTRY_URL: await serve(sentry.handler, atEnd),
				},
			],
			["signoz", { SIGNOZ_API_KEY: Signoz.API_KEY, SIGNOZ_URL: await serve(signoz.handler, atEnd) }],
			[
				"posthog",
				{
					POSTHOG_PERSONAL_API_KEY: Posthog.TOKEN,
					POSTHOG_PROJECT_ID: Posthog.PROJECT,
					POSTHOG_URL: await serve(posthog.handler, atEnd),
				},
			],
			["datadog", { DD_SITE: await serve(datadog.handler, atEnd), DD_APP_KEY: Datadog.TOKEN }],
		]),
		services: {
			"checkout-api": "checkout-api",
			storefront: "storefront",
			mailer: "mailer",
			// PostHog names the library an event comes from.
			"posthog-node": "checkout-api",
			web: "storefront",
			"posthog-python": "mailer",
		},
	}
}
