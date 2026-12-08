import { TemplateMinerConfig } from "./config"
import { Drain, type FullSearchStrategy } from "./drain"
import { LogCluster } from "./log-cluster"
import { LogMasker, MaskingInstruction } from "./masking"
import { Array as Arr } from "effect"

export interface AddLogMessageResult {
	changeType: string
	clusterId: number
	clusterSize: number
	templateMined: string
	clusterCount: number
}

export class TemplateMiner {
	drain: Drain
	private masker: LogMasker

	constructor(config?: TemplateMinerConfig) {
		const cfg = config ?? new TemplateMinerConfig()
		const paramStr = cfg.maskPrefix + "*" + cfg.maskSuffix

		const maskingInstructions = Arr.map(
			cfg.maskingInstructions,
			(mi) => new MaskingInstruction(mi.pattern, mi.maskWith),
		)

		this.masker = new LogMasker(maskingInstructions, cfg.maskPrefix, cfg.maskSuffix)

		this.drain = new Drain(
			cfg.drainDepth,
			cfg.drainSimTh,
			cfg.drainMaxChildren,
			cfg.drainMaxClusters,
			cfg.drainExtraDelimiters,
			paramStr,
			cfg.parametrizeNumericTokens,
		)
	}

	addLogMessage(logMessage: string): AddLogMessageResult {
		const maskedContent = this.masker.mask(logMessage)
		const [cluster, changeType] = this.drain.addLogMessage(maskedContent)
		return {
			changeType,
			clusterId: cluster.clusterId,
			clusterSize: cluster.size,
			templateMined: cluster.getTemplate(),
			clusterCount: this.drain.clusterCount,
		}
	}

	match(logMessage: string, fullSearchStrategy: FullSearchStrategy = "never"): LogCluster | null {
		const maskedContent = this.masker.mask(logMessage)
		return this.drain.match(maskedContent, fullSearchStrategy)
	}
}
