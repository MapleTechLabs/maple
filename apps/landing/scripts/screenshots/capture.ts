#!/usr/bin/env bun
/**
 * `bun run screenshots`: capture the landing site's app screenshots from the
 * local stack (`--set thread` for the feature-thread PNGs). Seed it first with `bun run seed:demo` at the repo root; the
 * time ranges come from that run's anchor.
 *
 * Signs in with a one-shot Clerk ticket (dev instances only, like
 * `bun run dev:signin`), renders at 2x, and writes webp via `cwebp`.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import {
	Number as Num,
	Config,
	Console,
	DateTime,
	Effect,
	FileSystem,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { chromium, type BrowserContext, type Page } from "playwright"
import { RELABEL, RELABEL_EXACT, SHOTS, TIMEZONE, VIEWPORT, type Shot } from "./shots"
import { THREAD_RELABEL, THREAD_SHOTS } from "./thread-shots"

const ROOT = new URL("../../../../", import.meta.url).pathname
const SEED_STATE = `${ROOT}scripts/seed-demo/.last-seed.json`

interface ShotSet {
	readonly shots: ReadonlyArray<Shot>
	readonly relabel: Readonly<Record<string, string>>
	readonly outDir: string
	readonly format: "webp" | "png"
}

const SETS = {
	landing: {
		shots: SHOTS,
		relabel: RELABEL,
		outDir: new URL("../../public/screenshots/", import.meta.url).pathname,
		format: "webp",
	},
	thread: {
		shots: THREAD_SHOTS,
		relabel: THREAD_RELABEL,
		outDir: new URL("../../../../feature-thread/", import.meta.url).pathname,
		format: "png",
	},
} satisfies Record<string, ShotSet>
const DEV_EMAIL = "david+clerk_test@gmail.com"
const MINUTE = 60_000

class CaptureError extends Schema.TaggedError<CaptureError>()("@maple/landing/CaptureError", {
	message: Schema.String,
	shot: Schema.optional(Schema.String),
}) {}

const SeedState = Schema.Struct({ anchor: Schema.DateTimeUtcFromString, orgId: Schema.NullOr(Schema.String) })

const pw = <A>(message: string, run: () => Promise<A>, shot?: string) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) =>
			new CaptureError({
				message: `${message}: ${String(cause)}`,
				shot,
			}),
	})

const ClerkUsers = Schema.Array(Schema.Struct({ id: Schema.String }))
const ClerkTicket = Schema.Struct({ token: Schema.String })
const encodeTicketRequest = Schema.encodeEffect(
	Schema.fromJsonString(Schema.Struct({ user_id: Schema.String, expires_in_seconds: Schema.Number })),
)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const mintTicket = Effect.fn("capture.mintTicket")(
	function* (email: string) {
		const secret = yield* Config.String("CLERK_SECRET_KEY").pipe(Config.withDefault(""))
		if (!Str.startsWith("sk_test_")(secret)) {
			return yield* new CaptureError({
				message: "CLERK_SECRET_KEY must be a development key (sk_test_…)",
			})
		}
		const client = (yield* HttpClient.HttpClient).pipe(
			HttpClient.mapRequest(HttpClientRequest.bearerToken(secret)),
			HttpClient.filterStatusOk,
		)
		const users = yield* client
			.get(`https://api.clerk.com/v1/users?email_address=${encodeURIComponent(email)}`)
			.pipe(
				Effect.flatMap((response) => response.json),
				Effect.flatMap(Schema.decodeUnknownEffect(ClerkUsers)),
			)
		const user = users[0]
		if (user === undefined) return yield* new CaptureError({ message: `no Clerk user ${email}` })
		const ticketRequest = yield* encodeTicketRequest({ user_id: user.id, expires_in_seconds: 600 })
		const ticket = yield* client
			.execute(
				HttpClientRequest.post("https://api.clerk.com/v1/sign_in_tokens").pipe(
					HttpClientRequest.bodyText(ticketRequest, "application/json"),
				),
			)
			.pipe(
				Effect.flatMap((response) => response.json),
				Effect.flatMap(Schema.decodeUnknownEffect(ClerkTicket)),
			)
		return ticket.token
	},
	Effect.mapError((cause) => new CaptureError({ message: `Clerk sign-in ticket: ${cause.message}` })),
)

const FREEZE_CSS = `
*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }
[data-sonner-toaster], #react-scan-root, .tsqd-parent-container { display: none !important; }
`

const relabel = (page: Page, labels: ShotSet["relabel"]) =>
	pw("relabel", () =>
		// Runs in the page: no module imports reach it, so plain string methods only.
		page.evaluate(
			([pairs, exact]) => {
				const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					const whole = exact.find(([from]) => node?.nodeValue?.trim() === from)
					if (whole) node.nodeValue = whole[1]
					for (const [from, to] of pairs) {
						if (node.nodeValue?.includes(from))
							node.nodeValue = node.nodeValue.split(from).join(to)
					}
				}
				for (const input of document.querySelectorAll<HTMLInputElement>("input[value]")) {
					for (const [from, to] of pairs) {
						if (input.value.includes(from)) input.value = input.value.split(from).join(to)
					}
				}
			},
			[Rec.toEntries(labels), Rec.toEntries(RELABEL_EXACT)] as const,
		),
	)

/** Network quiet and no skeletons left: the page is showing data, not a loading state. */
const settle = (page: Page, shot: string) =>
	pw(
		"wait for data",
		async () => {
			// Live sync holds a long-poll open, so the network never idles once it runs; the
			// skeleton check below is what proves the data arrived.
			await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined)
			await page.waitForFunction(
				() => document.querySelectorAll('[data-slot="skeleton"], .animate-pulse').length === 0,
				null,
				{
					timeout: 30_000,
				},
			)
			await page.waitForTimeout(400)
		},
		shot,
	)

const warehouseTime = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const shotUrl = (base: string, shot: Shot, anchor: number) => {
	const url = new URL(shot.route, base)
	for (const [key, value] of Rec.toEntries(shot.search ?? {})) {
		// TanStack Router reads non-string search values as JSON.
		url.searchParams.set(key, typeof value === "string" ? value : encodeJson(value))
	}
	// Dev-only plan-gate bypass: the demo org never went through billing onboarding.
	url.searchParams.set("quota_preview", "1")
	if (shot.range) {
		url.searchParams.set(
			"startTime",
			warehouseTime(Num.subtract(anchor, Num.multiply(shot.range.fromMinutes, MINUTE))),
		)
		url.searchParams.set(
			"endTime",
			warehouseTime(Num.subtract(anchor, Num.multiply(shot.range.toMinutes, MINUTE))),
		)
	}
	return url.toString()
}

const capture = Effect.fn("capture.shot")(function* (
	context: BrowserContext,
	base: string,
	shot: Shot,
	anchor: number,
	set: ShotSet,
) {
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
	const fs = yield* FileSystem.FileSystem
	const page = yield* Effect.acquireRelease(
		pw("open page", () => context.newPage(), shot.id),
		(page) => Effect.promise(() => page.close()),
	)
	const fakeNow = shot.fakeNowMinutes
	if (fakeNow !== undefined) {
		yield* pw(
			"clock",
			() =>
				page.clock.setFixedTime(
					DateTime.toDateUtc(DateTime.makeUnsafe(Num.sum(anchor, Num.multiply(fakeNow, MINUTE)))),
				),
			shot.id,
		)
	}
	yield* pw("navigate", () => page.goto(shotUrl(base, shot, anchor)), shot.id)
	yield* pw("freeze", () => page.addStyleTag({ content: FREEZE_CSS }), shot.id)
	yield* settle(page, shot.id)
	const setup = shot.setup
	if (setup) {
		yield* pw("setup", () => setup(page), shot.id)
		yield* settle(page, shot.id)
	}
	yield* relabel(page, set.relabel)

	const png = yield* fs.makeTempFileScoped({ suffix: ".png" })
	yield* pw("screenshot", () => page.screenshot({ path: png }), shot.id)
	const out = `${set.outDir}${shot.id}.${set.format}`
	yield* (
		set.format === "png"
			? fs.copyFile(png, out)
			: spawner.string(ChildProcess.make("cwebp", ["-quiet", "-q", "90", png, "-o", out]))
	).pipe(
		Effect.mapError(
			(cause) => new CaptureError({ message: `write ${out}: ${cause.message}`, shot: shot.id }),
		),
	)
	yield* Console.log(`  ✓ ${shot.id}  ${Str.replace(ROOT, "")(out)}`)
}, Effect.scoped)

const command = Command.make(
	"capture-screenshots",
	{
		set: Flag.Literals("set", ["landing", "thread"]).pipe(
			Flag.withDescription("Which shot list to capture"),
			Flag.withDefault("landing"),
		),
		only: Flag.String("only").pipe(Flag.withDescription("Comma-separated shot ids"), Flag.optional),
		web: Flag.String("web").pipe(
			Flag.withDescription("Local web origin"),
			Flag.withDefault(process.env.MAPLE_DEV_WEB_URL ?? "https://web.localhost"),
		),
		email: Flag.String("email").pipe(Flag.withDescription("Dev Clerk user"), Flag.withDefault(DEV_EMAIL)),
		list: Flag.Boolean("list").pipe(
			Flag.withDescription("Print each shot's URL and exit"),
			Flag.withDefault(false),
		),
	},
	Effect.fn("capture")(function* (flags) {
		const fs = yield* FileSystem.FileSystem
		const state = yield* fs.readFileString(SEED_STATE).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(SeedState))),
			Effect.mapError(
				() =>
					new CaptureError({
						message: `no seed state at ${SEED_STATE}. Run \`bun run seed:demo\` first.`,
					}),
			),
		)
		const anchor = DateTime.toEpochMillis(state.anchor)
		const set: ShotSet = SETS[flags.set]
		const wanted = Option.map(
			flags.only,
			(only) => new Set(Arr.map(Str.split(",")(only), (id) => Str.trim(id))),
		)
		const shots = Arr.filter(set.shots, (shot) =>
			Option.match(wanted, { onNone: () => true, onSome: (ids) => ids.has(shot.id) }),
		)
		if (shots.length === 0) return yield* new CaptureError({ message: "no shots match --only" })

		if (flags.list) {
			for (const shot of shots) yield* Console.log(`${shot.id}\n  ${shotUrl(flags.web, shot, anchor)}`)
			return
		}

		yield* Console.log(
			`capturing ${shots.length} shot(s) at anchor ${DateTime.formatIso(state.anchor)} (org ${state.orgId ?? "unknown"})`,
		)
		const ticket = yield* mintTicket(flags.email)
		const browser = yield* Effect.acquireRelease(
			pw("launch Chrome", () => chromium.launch({ channel: "chrome" })),
			(browser) => Effect.promise(() => browser.close()),
		)
		const context = yield* pw("new context", () =>
			browser.newContext({
				viewport: VIEWPORT,
				deviceScaleFactor: 2,
				timezoneId: TIMEZONE,
				colorScheme: "dark",
				reducedMotion: "reduce",
				ignoreHTTPSErrors: true,
			}),
		)
		// The dev org never went through billing, so the plan gate would hold every page on
		// the plan picker. Answer the customer read with an active plan instead.
		yield* pw("stub billing", () =>
			context.route("**/internal/billing/customer", (route) =>
				route.fulfill({
					status: 200,
					contentType: "application/json",
					body: encodeJson({
						id: state.orgId ?? "demo",
						subscriptions: [{ planId: "startup", status: "active" }],
					}),
				}),
			),
		)
		const signIn = yield* pw("open sign-in", () => context.newPage())
		yield* pw("sign in", async () => {
			await signIn.goto(`${flags.web}/sign-in?__clerk_ticket=${encodeURIComponent(ticket)}`)
			await signIn.waitForURL((url) => !Str.startsWith("/sign-in")(url.pathname), { timeout: 30_000 })
			await signIn.close()
		})

		// The thread set's folder is gitignored, so a fresh checkout has none.
		yield* fs
			.makeDirectory(set.outDir, { recursive: true })
			.pipe(
				Effect.mapError(
					(cause) => new CaptureError({ message: `create ${set.outDir}: ${cause.message}` }),
				),
			)
		yield* Effect.forEach(shots, (shot) => capture(context, flags.web, shot, anchor, set), {
			discard: true,
		})
	}, Effect.scoped),
).pipe(Command.withDescription("Capture landing screenshots from the seeded local stack"))

Command.run(command, { version: "1.0.0" }).pipe(
	Effect.provide([FetchHttpClient.layer, NodeServices.layer]),
	NodeRuntime.runMain,
)
