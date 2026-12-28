import type { ChildProcess, SpawnOptions } from 'node:child_process'

export interface CliRuntimeLimits {
  readonly stdoutBytes: number
  readonly stderrBytes: number
  readonly lineBytes: number
  readonly records: number
  readonly diagnostics: number
}

export const DEFAULT_CLI_RUNTIME_LIMITS: CliRuntimeLimits = Object.freeze({
  stdoutBytes: 4 * 1024 * 1024,
  stderrBytes: 256 * 1024,
  lineBytes: 1024 * 1024,
  records: 50_000,
  diagnostics: 100,
})

export type MalformedLinePolicy = 'skip' | 'error'
/** Answer of a process-group probe. Only `gone` is a proof; every doubt is `not_proven_gone`. */
export type CliProcessGroupState = 'gone' | 'not_proven_gone'
export type CliStdoutMode = 'jsonl' | 'text'

export interface CliRunSpecification {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly homeProjection?: CliHomeProjection | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly terminationGraceMs?: number | undefined
  readonly limits?: Partial<CliRuntimeLimits> | undefined
  readonly malformedLinePolicy?: MalformedLinePolicy | undefined
  /** Parse newline-delimited JSON or collect bounded terminal text. */
  readonly stdoutMode?: CliStdoutMode | undefined
  readonly stdinResponder?: ((record: Record<string, unknown>) => Promise<string | null>) | undefined
}

export interface CliRuntimeDiagnostic {
  readonly kind: 'malformed_line' | 'stderr' | 'cli_home_projection_created' | 'cli_home_projection_cleanup_status'
  readonly message: string
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface CliHomeGeneratedFile {
  readonly path: string
  readonly content: string
  readonly mode?: number | undefined
}

export interface CliHomeBaseProfileInput {
  readonly sourcePath: string
  readonly targetPath: string
  readonly mode?: number | undefined
}

export interface CliHomeProjectionSpecification {
  readonly prefix: string
  readonly envVar?: string | undefined
  readonly generatedFiles?: Readonly<Record<string, CliHomeGeneratedFile>> | undefined
  readonly baseProfileInputs?: Readonly<Record<string, CliHomeBaseProfileInput>> | undefined
  readonly approvedBaseProfileRoots?: readonly string[] | undefined
  readonly requiredDirectories?: readonly string[] | undefined
}

export interface CliHomeProjection {
  readonly root: string
  readonly env: Readonly<Record<string, string>>
  readonly generatedPaths: Readonly<Record<string, string>>
  readonly baseProfilePaths: Readonly<Record<string, string>>
  readonly requiredDirectories: readonly string[]
  cleanup(): Promise<void>
}

export interface CliRuntimeDependencies {
  /** Trusted host admission of the exact immutable candidate, after all projections. */
  readonly beforeSpawn?: ((candidate: Readonly<{
    command: string
    args: readonly string[]
    cwd: string | undefined
    env: Readonly<Record<string, string>> | undefined
    /** Cancel qualification work if admission times out or the caller aborts. */
    signal: AbortSignal
  }>) => void | Promise<void>) | undefined
  readonly spawn?: ((command: string, args: readonly string[], options: SpawnOptions) => ChildProcess) | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly killProcessTree?: ((child: ChildProcess, signal: NodeJS.Signals) => void) | undefined
  /**
   * Answers whether the process group of the child is proven gone. It is used only when a cancel, a time
   * limit or an output overflow stops a run in verified mode. Injected together with `killProcessTree`
   * it selects the simulated mode, where only the two injected functions are called. With a native spawn
   * and no `killProcessTree` it replaces the default probe. In every other case it is ignored.
   */
  readonly probeProcessGroup?: ((child: ChildProcess) => CliProcessGroupState) | undefined
  readonly setTimer?: typeof setTimeout | undefined
  readonly clearTimer?: typeof clearTimeout | undefined
  readonly onDiagnostic?: ((diagnostic: CliRuntimeDiagnostic) => void) | undefined
}
