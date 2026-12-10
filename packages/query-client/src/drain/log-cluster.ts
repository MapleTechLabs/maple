import { Array as Arr, String as Str } from "effect"
export class LogCluster {
	private _logTemplateTokens: ReadonlyArray<string>
	clusterId: number
	size: number
	private cachedTemplate: string | undefined

	constructor(logTemplateTokens: ReadonlyArray<string>, clusterId: number) {
		this._logTemplateTokens = [...logTemplateTokens]
		this.clusterId = clusterId
		this.size = 1
	}

	get logTemplateTokens(): ReadonlyArray<string> {
		return this._logTemplateTokens
	}

	setTemplateTokens(tokens: ReadonlyArray<string>): void {
		this._logTemplateTokens = [...tokens]
		this.cachedTemplate = undefined
	}

	getTemplate(): string {
		if (this.cachedTemplate === undefined) {
			this.cachedTemplate = Arr.join(this._logTemplateTokens, " ")
		}
		return this.cachedTemplate
	}

	toString(): string {
		return `ID=${Str.padEnd(5)(String(this.clusterId))} : size=${Str.padEnd(10)(String(this.size))}: ${this.getTemplate()}`
	}
}
