import { type MaskingInstructionConfig, TemplateMinerConfig } from "./config"
import { TemplateMiner } from "./template-miner"

/**
 * Maple's Drain masks; a template shows each as `<maskWith>`. Order matters: IPs and UUIDs first,
 * then generic numbers, so a UUID isn't masked by the numeric token.
 */
export const LOG_TEMPLATE_MASKS: ReadonlyArray<MaskingInstructionConfig> = [
	{ pattern: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", maskWith: "uuid" },
	{ pattern: "(?<!\\d)\\d+\\.\\d+\\.\\d+\\.\\d+", maskWith: "ip" },
	{ pattern: "0x[0-9a-fA-F]+", maskWith: "hex" },
	{
		pattern: "(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}",
		maskWith: "email",
	},
]

/** A Drain miner with Maple's masking: every pattern tool clusters with the same rules. */
export const makeLogTemplateMiner = (): TemplateMiner => {
	const config = new TemplateMinerConfig()
	config.maskingInstructions = [...LOG_TEMPLATE_MASKS]
	return new TemplateMiner(config)
}
