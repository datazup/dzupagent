import { describe, expect, it, vi } from 'vitest'
import type { DeploymentHistoryStoreInterface } from '../deploy/deployment-history-store.js'
import {
  checkRecoveryCopilotConfigured,
  checkRollbackAvailable,
  computeAllSignals,
} from '../deploy/signal-checkers.js'

describe('checkRecoveryCopilotConfigured', () => {
  it('is false without a config', () => {
    expect(checkRecoveryCopilotConfigured(undefined)).toBe(false)
  })

  it('is true when the config carries a recovery or recoveryCopilot key', () => {
    expect(checkRecoveryCopilotConfigured({ recovery: {} })).toBe(true)
    expect(checkRecoveryCopilotConfigured({ recoveryCopilot: false })).toBe(true)
  })

  it('matches recovery tools by string or object name, case-insensitively', () => {
    expect(checkRecoveryCopilotConfigured({ tools: [{ name: 'RecoveryCopilot' }] })).toBe(true)
    expect(checkRecoveryCopilotConfigured({ tools: ['search', 'Recovery_Copilot'] })).toBe(true)
    expect(checkRecoveryCopilotConfigured({ tools: ['my-recovery-helper'] })).toBe(true)
  })

  it('is false when no tool or key mentions recovery', () => {
    expect(checkRecoveryCopilotConfigured({ tools: ['search', { name: 'shell' }] })).toBe(false)
    expect(checkRecoveryCopilotConfigured({ tools: [] })).toBe(false)
    expect(checkRecoveryCopilotConfigured({ guardrails: { maxTokens: 10 } })).toBe(false)
  })
})

describe('checkRollbackAvailable', () => {
  it('returns no rollback without a project id and does not call the checker', async () => {
    const checker = vi.fn(async () => ({ available: true, revisionCount: 3 }))

    await expect(checkRollbackAvailable(undefined, checker)).resolves.toEqual({ available: false, revisionCount: 0 })
    expect(checker).not.toHaveBeenCalled()
  })

  it('returns no rollback without a checker', async () => {
    await expect(checkRollbackAvailable('proj-1')).resolves.toEqual({ available: false, revisionCount: 0 })
  })

  it('returns the checker result for the given project', async () => {
    const checker = vi.fn(async () => ({ available: true, revisionCount: 4, latestRevisionId: 'rev-9' }))

    await expect(checkRollbackAvailable('proj-1', checker)).resolves.toEqual({
      available: true,
      revisionCount: 4,
      latestRevisionId: 'rev-9',
    })
    expect(checker).toHaveBeenCalledExactlyOnceWith('proj-1')
  })

  it('treats a failing checker as no rollback', async () => {
    const checker = vi.fn(async () => {
      throw new Error('registry offline')
    })

    await expect(checkRollbackAvailable('proj-1', checker)).resolves.toEqual({ available: false, revisionCount: 0 })
  })
})

describe('computeAllSignals', () => {
  it('with only a confidence config yields a lone zero recovery signal and blocks', async () => {
    const result = await computeAllSignals({ confidenceConfig: { environment: 'staging' } })

    expect(result.recoveryConfigured).toBe(false)
    expect(result.rollbackAvailable).toBe(false)
    expect(result.historicalRate).toBeNull()
    expect(result.confidence.environment).toBe('staging')
    expect(result.confidence.signals.map((s) => [s.name, s.score])).toEqual([['recoveryReadiness', 0]])
    expect(result.confidence.overallScore).toBe(0)
    expect(result.confidence.decision).toBe('block')
  })

  it('feeds every supplied signal into the calculator and queries history for the environment over 30 days', async () => {
    const successRate = { successRate: 0.95, totalDeployments: 20, successCount: 19 }
    const getSuccessRate = vi.fn(async () => successRate)
    const historyStore = { getSuccessRate } as unknown as DeploymentHistoryStoreInterface
    const rollbackChecker = vi.fn(async () => ({ available: true, revisionCount: 2 }))

    const result = await computeAllSignals({
      confidenceConfig: { environment: 'production' },
      agentConfig: { tools: ['recovery_copilot'] },
      projectId: 'proj-7',
      rollbackChecker,
      historyStore,
      testCoverage: 92,
      guardrails: { passed: true, errorCount: 0, warningCount: 0 },
      changeRisk: { filesChanged: 1, linesChanged: 50, criticalFilesChanged: false },
    })

    expect(getSuccessRate).toHaveBeenCalledExactlyOnceWith('production', 30)
    expect(rollbackChecker).toHaveBeenCalledExactlyOnceWith('proj-7')
    expect(result.recoveryConfigured).toBe(true)
    expect(result.rollbackAvailable).toBe(true)
    expect(result.historicalRate).toBe(successRate)
    expect(Object.fromEntries(result.confidence.signals.map((s) => [s.name, s.score]))).toEqual({
      recoveryReadiness: 100,
      historicalSuccess: 100,
      testCoverage: 92,
      guardrailCompliance: 100,
      changeRisk: 98,
    })
    // (5 + 15 + 18.4 + 15 + 9.8) / 0.65 = 97.2 -> 97
    expect(result.confidence.overallScore).toBe(97)
    expect(result.confidence.decision).toBe('auto_deploy')
  })

  it('lowers the decision when guardrails fail and change risk is high', async () => {
    const result = await computeAllSignals({
      confidenceConfig: { environment: 'production' },
      testCoverage: 40,
      guardrails: { passed: false, errorCount: 3, warningCount: 2 },
      changeRisk: { filesChanged: 30, linesChanged: 5000, criticalFilesChanged: true },
    })

    expect(Object.fromEntries(result.confidence.signals.map((s) => [s.name, s.score]))).toEqual({
      recoveryReadiness: 0,
      testCoverage: 40,
      guardrailCompliance: 30,
      changeRisk: 0,
    })
    expect(result.confidence.decision).toBe('block')
  })
})
