import { describe, expect, it } from 'vitest'
import { DeployConfidenceCalculator } from '../deploy/confidence-calculator.js'
import type { ConfidenceSignal, DeployConfidence, GateDecision } from '../deploy/confidence-types.js'
import { DeployGate } from '../deploy/deploy-gate.js'

const COMPUTED_AT = new Date('2026-11-28T12:00:00.000Z')

function signal(name: string, score: number, extra: Partial<ConfidenceSignal> = {}): ConfidenceSignal {
  return { name, score, weight: 1, source: 'fixture', stale: false, timestamp: COMPUTED_AT, ...extra }
}

function confidence(decision: GateDecision, signals: ConfidenceSignal[], overallScore = 80): DeployConfidence {
  return { overallScore, decision, signals, explanation: 'fixture', environment: 'production', computedAt: COMPUTED_AT }
}

function gate(): DeployGate {
  return new DeployGate(new DeployConfidenceCalculator({ environment: 'production' }))
}

describe('DeployGate.check', () => {
  it('returns the calculator assessment', () => {
    const calc = new DeployConfidenceCalculator({ environment: 'staging' })
    calc.addCustomSignal(signal('fixture', 75))

    const result = new DeployGate(calc).check()

    expect(result.environment).toBe('staging')
    expect(result.overallScore).toBe(75)
    expect(result.decision).toBe('deploy_with_warnings')
  })

  it('blocks when the calculator has no signals', () => {
    expect(gate().check().decision).toBe('block')
  })
})

describe('DeployGate.exitCode', () => {
  it.each([
    ['auto_deploy', 0],
    ['deploy_with_warnings', 0],
    ['require_approval', 1],
    ['block', 1],
  ] as const)('%s -> %i', (decision, code) => {
    expect(gate().exitCode(confidence(decision, []))).toBe(code)
  })
})

describe('DeployGate.formatForCI', () => {
  it('prints the header with decision label, icon, environment, score and time', () => {
    const lines = gate().formatForCI(confidence('auto_deploy', [], 93)).split('\n')

    expect(lines[0]).toBe('='.repeat(60))
    expect(lines[1]).toBe('  Deploy Gate: [PASS] AUTO DEPLOY')
    expect(lines[2]).toBe('  Environment: production')
    expect(lines[3]).toBe('  Confidence:  93/100')
    expect(lines[4]).toBe('  Computed:    2026-11-28T12:00:00.000Z')
    expect(lines[5]).toBe('='.repeat(60))
  })

  it('omits the signals block and the action block for a passing result without signals', () => {
    const text = gate().formatForCI(confidence('deploy_with_warnings', []))

    expect(text).toContain('[WARN] DEPLOY WITH WARNINGS')
    expect(text).not.toContain('Signals:')
    expect(text).not.toContain('Action Required:')
  })

  it('lists signals weakest first with score bars, stale tags and details', () => {
    const text = gate().formatForCI(
      confidence('deploy_with_warnings', [
        signal('strong', 100),
        signal('weak', 20, { stale: true, details: 'old report' }),
        signal('middle', 80),
      ]),
    )
    const lines = text.split('\n')
    const start = lines.indexOf('  Signals:')

    expect(start).toBeGreaterThan(0)
    expect(lines.slice(start + 1, start + 5)).toEqual([
      '    [==--------] weak: 20/100 [STALE]',
      '         old report',
      '    [========--] middle: 80/100',
      '    [==========] strong: 100/100',
    ])
  })

  it('asks to resolve failing signals when blocked', () => {
    const text = gate().formatForCI(confidence('block', [], 10))

    expect(text).toContain('[FAIL] BLOCKED')
    expect(text).toContain('  Action Required:\n    Resolve failing signals before deployment can proceed.')
    expect(text).not.toContain('manual approval')
  })

  it('asks for a manual approval when approval is required', () => {
    const text = gate().formatForCI(confidence('require_approval', [], 55))

    expect(text).toContain('[HOLD] REQUIRES APPROVAL')
    expect(text).toContain('  Action Required:\n    A manual approval is required to continue deployment.')
    expect(text).not.toContain('Resolve failing signals')
  })
})
