import { Array as Arr, String as Str } from "effect"
export class LogCluster {
	logTemplateTokens: string[]
	clusterId: number
	size: number
	private cachedTemplate: string | undefined

	constructor(logTemplateTokens: string[], clusterId: number) {
		this.logTemplateTokens = [...logTemplateTokens]
		this.clusterId = clusterId
		this.size = 1
	}

	setTemplateTokens(tokens: string[]): void {
		this.logTemplateTokens = tokens
		this.cachedTemplate = undefined
	}

	getTemplate(): string {
		if (this.cachedTemplate === undefined) {
			this.cachedTemplate = Arr.join(this.logTemplateTokens, " ")
		}
		return this.cachedTemplate
	}

	toString(): string {
		return `ID=${Str.padEnd(5)(String(this.clusterId))} : size=${Str.padEnd(10)(String(this.size))}: ${this.getTemplate()}`
	}
}
