// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "@maple/views/parity/baseline"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { effectUiHtml } from "@maple/views/parity/render"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Effect, pipe, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import type { FixedMetricSeries } from "@maple/views/charts/fixed-metric-series"
import { NO_KEYS, PACKAGE_TAB_VALUES, SETUP_TAB_VALUES } from "../../page/kit/guided-setup"
import { sdkSnippets } from "../../page/kit/sdk-snippets"
import {
	downMonitor,
	heartbeatMonitor,
	httpMonitor,
	pausedMonitor,
} from "../../page/kit/uptime/test-monitors"
import {
	AlertSeverityBadge,
	BudgetBar,
	IssueSeverityIcon,
	UptimeStatusChip,
	UptimeStatusSquare,
} from "./AlertMarks"
import { CodeBlock } from "./CodeBlock"
import { environmentEntries, EnvironmentSwitcher } from "./EnvironmentSwitcher"
import { ConnectInstructions, FrameworkPicker } from "./GuidedSetup"
import { HealthGapNotice } from "./HealthGapNotice"
import { WidgetShell } from "./WidgetShell"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/overview-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

const NOW = Date.UTC(2026, 9, 1, 12, 0, 0)

beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("alert, SLO, error and uptime marks parity", () => {
	it("alert severities", async () => {
		for (const severity of ["warning", "critical"] as const) {
			expect(
				await baselineDifference((h) => AlertSeverityBadge(h, severity, "w-18 justify-center")),
			).toBeNull()
		}
	})

	it("budget bars, spent, partly spent and without data", async () => {
		for (const budget of [null, 0.82, 0.12, -0.3]) {
			expect(await baselineDifference((h) => BudgetBar(h, budget))).toBeNull()
		}
	})

	it("error severities, unset included", async () => {
		for (const severity of [null, "low", "medium", "high", "critical"] as const) {
			expect(await baselineDifference((h) => IssueSeverityIcon(h, severity, 16))).toBeNull()
		}
	})

	it("uptime chips and squares", async () => {
		for (const monitor of [httpMonitor(), downMonitor(), pausedMonitor(), heartbeatMonitor()]) {
			expect(
				await baselineDifference((h) =>
					HStack(h, {}).children(UptimeStatusSquare(h, monitor), UptimeStatusChip(h, monitor, NOW)),
				),
			).toBeNull()
		}
	})
})

describe("health gap notice parity", () => {
	it("each gap", async () => {
		for (const gap of ["alerts", "anomalies", "both"] as const) {
			expect(await baselineDifference((h) => HealthGapNotice(h, gap))).toBeNull()
		}
	})
})

describe("widget shell parity", () => {
	const legend = (count: number) =>
		Arr.map(Arr.range(1, count), (index) => ({
			key: `s${index}`,
			label: `Series ${index}`,
			color: "red",
		}))

	type ShellCase = Readonly<{
		title: string
		legend: ReadonlyArray<FixedMetricSeries>
		titleHint: Readonly<{ text: string; href?: string }> | undefined
		contentClassName: string | undefined
		footer: ReadonlyArray<string> | undefined
		value: string | undefined
	}>
	const none = { titleHint: undefined, contentClassName: undefined, footer: undefined, value: undefined }

	it("bare, with a legend, a value, a footer and hints", async () => {
		const cases: ReadonlyArray<ShellCase> = [
			{ ...none, title: "Request volume", legend: [] },
			{ ...none, title: "Latency", legend: legend(3) },
			{ ...none, title: "Latency", legend: legend(7) },
			{ ...none, title: "Error rate", legend: [], value: "1.2%", footer: ["Total", " ", "42"] },
			{
				...none,
				title: "Docs",
				legend: [],
				titleHint: { text: "About", href: "https://maple.dev/docs" },
			},
			{
				...none,
				title: "Hint",
				legend: legend(2),
				titleHint: { text: "About" },
				contentClassName: "p-0",
			},
		]
		for (const item of cases) {
			const value = item.value
			const options = {
				title: item.title,
				legend: item.legend,
				titleHint: item.titleHint,
				contentClassName: item.contentClassName,
				footer: item.footer,
			}
			expect(
				await baselineDifference((h) =>
					WidgetShell(
						h,
						{
							...options,
							headerValue: value === undefined ? undefined : h.span.children(value),
						},
						h.div.children("chart"),
					),
				),
			).toBeNull()
		}
	})
})

describe("code block parity", () => {
	type BlockCase = Readonly<{
		code: string
		language: string | undefined
		lang: string | undefined
		isPlain: boolean | undefined
		className: string | undefined
		copy: boolean
	}>
	const plain = { language: undefined, lang: undefined, isPlain: undefined, className: undefined }

	it("plain, highlighted, one line and many, with and without copy", async () => {
		const cases: ReadonlyArray<BlockCase> = [
			{ ...plain, code: "npm install @maple-dev/sdk", language: "shell", copy: true },
			{
				...plain,
				code: "const a = 1\nconst b = <T,>(x: T) => x",
				language: "TypeScript",
				lang: "ts",
				copy: true,
			},
			{ ...plain, code: "Paste this <prompt> & go", isPlain: true, copy: false, className: "rr-block" },
		]
		for (const item of cases) {
			const { copy, ...options } = item
			expect(
				await baselineDifference((h) =>
					CodeBlock(h, { ...options, copyKey: copy ? "code" : undefined }),
				),
			).toBeNull()
		}
	})
})

describe("environment switcher parity", () => {
	it("all environments and one picked, with the controls beside it", async () => {
		for (const value of ["__all__", "staging", "unknown"]) {
			await expectHeld((h) =>
				EnvironmentSwitcher(h, {
					id: "overview-environment",
					value,
					entries: environmentEntries("__all__", ["production", "staging"]),
					onPick: () => null,
					toView: (parts) =>
						HStack(h, { gap: "2" }).children(...parts, h.span.children("controls")),
				}),
			)
		}
	})
})

describe("guided setup parity", () => {
	it("the stack picker, compact and labelled", async () => {
		for (const compact of [true, false]) {
			for (const selected of ["nodejs", "python"]) {
				expect(
					await baselineDifference((h) =>
						FrameworkPicker(h, { selected, compact, onSelect: () => null }),
					),
				).toBeNull()
			}
		}
	})

	it("every framework, tab and key state, boxed and flush", async () => {
		const keySets = [
			NO_KEYS,
			{ publicKey: "maple_pk_1", privateKey: null },
			{ publicKey: "maple_pk_1", privateKey: "maple_sk_2" },
		]
		for (const snippet of sdkSnippets) {
			for (const setupTab of SETUP_TAB_VALUES) {
				for (const keys of keySets) {
					for (const variant of ["boxed", "flush"] as const) {
						const packageTab = PACKAGE_TAB_VALUES[1] ?? "npm"
						expect(
							await baselineDifference((h) =>
								h.div.children(
									ConnectInstructions(h, {
										framework: snippet.language,
										keys,
										setupTab,
										packageTab,
										onSetupTab: () => null,
										onPackageTab: () => null,
										variant,
									}),
								),
							),
						).toBeNull()
					}
				}
			}
		}
	})
})
