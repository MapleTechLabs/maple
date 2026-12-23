import { describe, expect, it } from "vitest"
import { plannedUnit } from "./__fixtures__/records"
import { confirmedRecord, needsValidationRecord } from "./__fixtures__/records"
import {
	type AgentContext,
	candidateVerifierPrompt,
	companionFileOf,
	criticPrompt,
	hunterPrompt,
	recordVerifierPrompt,
	refusedBlockRefsRepair,
	synthesisPrompt,
	VERBATIM,
} from "./prompts"
import {
	COMPANION_FILES,
	COMPANION_REQUIRED_SECTIONS,
	findBlock,
	ORDINARY_BLOCK_REFS,
	SKILL_BLOCK_REFS,
	skillFile,
} from "./skill"
import { Array as Arr, Number as Num, Option, Record as Rec, String as Str } from "effect"

const context: AgentContext = {
	agentId: "hunter-1",
	toolGuidance: "Read files with read_file.",
	execution: { _tag: "Unavailable", blocker: "no OS-enforced sandbox" },
}

const prompt = hunterPrompt(
	{
		architectureMd: "ARCHITECTURE-SUMMARY",
		units: [plannedUnit],
		carriedExclusions: [],
		peers: [{ peer_coverage_id: "peer-unit", attack_class: "Injection", starting_paths: ["src/a.ts"] }],
		scratchPath: "agents/hunter-1/scratch",
		artifactsPath: "agents/hunter-1/artifacts",
		promotionAllowlist: "none",
	},
	context,
)

it("skill blocks", () => {
	// gives each ordinary attack class exactly its own block
	const texts = Arr.map(ORDINARY_BLOCK_REFS, (ref) => findBlock(ref)?.text ?? "")
	expect
		.soft(
			Arr.map(texts, (text) =>
				Option.getOrUndefined(
					Option.map(Str.match(/\(subagent_type/g)(text), (found) => found.length),
				),
			),
		)
		.toEqual(Arr.map(texts, () => 1))
	expect.soft(Arr.map(texts, (text) => Str.startsWith("**")(text))).toEqual(Arr.map(texts, () => true))

	// keeps the closing caveat with the last ordinary block
	expect.soft(findBlock("ATTACK-CLASSES.md#Obvious things")?.text).toContain("A flag is not a finding")

	// resolves the three sections every companion must carry
	for (const file of COMPANION_FILES) {
		for (const section of COMPANION_REQUIRED_SECTIONS) {
			expect
				.soft(
					Option.exists(Option.fromUndefinedOr(findBlock(`${file}#${section}`)), (block) =>
						Str.startsWith(`## ${section}`)(block.text),
					),
					`${file}#${section}`,
				)
				.toBe(true)
		}
	}

	// extracts every verbatim prompt as an exact excerpt of its skill file
	const sources = [
		"HUNTING.md",
		"VALIDATION-AND-REPORTING.md",
		"RECONNAISSANCE.md",
		"SKILL.md",
		"prompt-parts.md",
	] as const
	const all = [
		...Arr.filter(Rec.values(VERBATIM), (value): value is string => typeof value === "string"),
		...Rec.values(VERBATIM.recon),
	]
	for (const text of all) {
		expect.soft(text.length).toBeGreaterThan(100)
		expect.soft(Arr.some(sources, (file) => Str.includes(text)(skillFile(file)))).toBe(true)
	}
})

it("hunterPrompt", () => {
	// carries every selected block verbatim
	for (const ref of [plannedUnit.ordinary_attack_class_block!, ...plannedUnit.selected_companion_blocks]) {
		expect.soft(prompt).toContain(findBlock(ref)!.text)
	}

	// orders the parts as the skill requires
	const at = (search: string) => Option.getOrElse(Str.indexOf(search)(prompt), () => -1)
	const positions = [
		at("Your goal is to find"),
		at(VERBATIM.coreHuntingMethod),
		at(VERBATIM.coreValidationRules),
		at(VERBATIM.secretRule),
		at("ARCHITECTURE-SUMMARY"),
		at(VERBATIM.structuredHunterResult),
		at(plannedUnit.coverage_id),
		at(findBlock("ATTACK-CLASSES.md#Access control")!.text),
		at("CLIENT-SIDE.md#Core discipline: no browser surface"),
		at("\n\n=== AUDIT DATA ===\n\n"),
		at("peer-unit"),
	]
	expect.soft(Arr.every(positions, (p) => p >= 0)).toBe(true)
	expect.soft(Arr.sort(positions, Num.Order)).toEqual(positions)

	// leaves execution scaffolding out when execution is unavailable and asks for a validation plan
	const available = hunterPrompt(
		{
			architectureMd: "ARCHITECTURE-SUMMARY",
			units: [plannedUnit],
			carriedExclusions: [],
			peers: [],
			scratchPath: "agents/hunter-1/scratch",
			artifactsPath: "agents/hunter-1/artifacts",
			promotionAllowlist: "declared per check",
		},
		{ ...context, execution: { _tag: "Available", limits: "60s, 512 MiB" } },
	)
	const confirmedBranch = '"const":"confirmed"'
	for (const scaffold of [
		"agents/hunter-1/scratch",
		"agents/hunter-1/artifacts",
		confirmedBranch,
		VERBATIM.promotion,
	]) {
		expect.soft(available).toContain(scaffold)
		expect.soft(prompt).not.toContain(scaffold)
	}
	expect.soft(prompt).toContain("Propose every lead as needs_validation")
	expect.soft(prompt).toContain("concrete validation_plan")

	// tells the hunter not to execute when the sandbox is unavailable
	expect
		.soft(prompt)
		.toContain("No target-controlled execution is available in this run: no OS-enforced sandbox")
})

describe("companionFileOf", () => {
	it("takes the file part of a reference and keeps a bare file name whole", () => {
		expect([
			companionFileOf("CLIENT-SIDE.md#Core discipline"),
			companionFileOf("CLIENT-SIDE.md"),
		]).toEqual(["CLIENT-SIDE.md", "CLIENT-SIDE.md"])
	})
})

describe("estimated severity", () => {
	const estimate = {
		likelihood: { score: "low", reason: "needs a leaked key id" },
		impact: { score: "high", reason: "cross-tenant key roll" },
		overall_severity: "low",
	} as const

	it("asks hunters for an estimate beside each lead, calibrated by the skill's anchors", () => {
		expect
			.soft(prompt)
			.toContain("Every needs_validation candidate therefore also carries `estimated_severity`")
		// The skill's calibration anchors through its high/medium discriminator, verbatim.
		expect.soft(prompt).toContain(VERBATIM.severityAnchors)
		expect.soft(prompt).toContain("The high/medium discriminator")

		// asks a candidate verifier for its own estimate at the top level of a needs_validation decision
		const verifier = candidateVerifierPrompt(
			{
				candidate: needsValidationRecord,
				linkedChecks: [],
				architectureFacts: "",
				companionValidationBlocks: [],
				priorRecords: [],
			},
			context,
		)
		expect
			.soft(verifier)
			.toContain('{"decision": "needs_validation", "record": {...}, "estimated_severity": {...}}')

		// shows a record verifier a lead's current estimate, and none for a confirmed record
		expect
			.soft(recordVerifierPrompt(needsValidationRecord, context, estimate))
			.toContain(JSON.stringify(estimate))
		const confirmedPrompt = recordVerifierPrompt(confirmedRecord, context, null)
		expect.soft(confirmedPrompt).not.toContain("The record's current estimate")
		expect.soft(confirmedPrompt).not.toContain("The record carries no estimate yet")
	})
})

describe("valid block references in planning prompts", () => {
	const synthesis = synthesisPrompt(
		{ target: "acme/api", profile: "deep", scopePaths: [], reconResults: [], priorSummary: "none" },
		context,
	)
	const critic = criticPrompt(
		{
			kind: "post-wave",
			architectureMd: "",
			ledger: [],
			candidateStates: [],
			priorGapSummary: "none",
			hunterUncovered: [],
		},
		context,
	)
	const lines = (text: string) => new Set(Str.split("\n")(text))

	it("lists every block the skill defines, one per line, to the critic and to synthesis", () => {
		const missing = (text: string) => Arr.filter(SKILL_BLOCK_REFS, (ref) => !lines(text).has(ref))
		expect.soft(missing(critic)).toEqual([])
		expect.soft(missing(synthesis)).toEqual([])

		// gives a critic repair turn the refused references and every valid one
		const repair = refusedBlockRefsRepair([
			"WEB-PROTOCOL-AND-AUTH.md#Bearer tokens",
			"WEB-PROTOCOL-AND-AUTH.md#Core discipline",
			"DATA-ISOLATION-AND-LIFECYCLE.md#Export, backup, restore, and migration attack classes",
		])
		expect
			.soft(
				lines(repair).has(
					"- DATA-ISOLATION-AND-LIFECYCLE.md#Export, backup, restore, and migration attack classes: a companion block, not an ordinary attack-class block; list it in selected_companion_blocks instead",
				),
			)
			.toBe(true)
		expect
			.soft(lines(repair).has("- WEB-PROTOCOL-AND-AUTH.md#Bearer tokens: not a block of the skill"))
			.toBe(true)
		expect
			.soft(
				lines(repair).has(
					"- WEB-PROTOCOL-AND-AUTH.md#Core discipline: a section the parent adds to every unit; name an ordinary_attack_class_block instead",
				),
			)
			.toBe(true)
		expect.soft(Arr.filter(SKILL_BLOCK_REFS, (ref) => !lines(repair).has(ref))).toEqual([])
	})
})
