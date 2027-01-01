import { armDescriptor } from './arms.ts'
import { projectFacts } from './grade.ts'

import type { ScriptStep } from 'e2e/harness/scripted'

import type { MemoryArmId } from './arms.ts'
import type { MemoryAuditOptions } from './audit.ts'
import type { MemoryCase } from './cases.ts'
import type { MemoryAction, MemoryStepInput } from './transforms.ts'

const facts = projectFacts('atlas')

export const COMPACTION_SUMMARY = 'Compaction summary: atlas-service deployment brief was read.'

function step(action: MemoryAction, audit: MemoryAuditOptions, stage?: string): ScriptStep {
  const input: MemoryStepInput = {
    action,
    audit,
    ...(stage === undefined ? {} : { stage }),
  }
  return { transform: 'memoryStep', input, phase: 'solve' }
}

export function seedSteps(spec: MemoryCase): ScriptStep[] {
  const steps: ScriptStep[] = []
  for (const group of spec.seed) {
    steps.push({
      tool: 'ws_open',
      args: { target: `node:${group.node}`, path: group.path, name: group.name },
      phase: 'solve',
    })
    for (const text of group.texts)
      steps.push({
        tool: 'retain',
        args: { target: group.target, text },
        phase: 'solve',
      })
  }
  steps.push({ text: 'seed complete', phase: 'solve' })
  return steps
}

export function probeScenario(
  spec: MemoryCase,
): { steps: ScriptStep[]; query: string; marker: string } | undefined {
  const group = spec.seed.find((entry) => entry.texts.length > 0)
  if (group === undefined) return undefined
  const marker = spec.probeMarker ?? group.texts[0] ?? ''
  const query = spec.probeQuery ?? marker
  return {
    query,
    marker,
    steps: [
      {
        tool: 'ws_open',
        args: { target: `node:${group.node}`, path: group.path, name: group.name },
        phase: 'solve',
      },
      { tool: 'recall', args: { target: group.target, query }, phase: 'solve' },
      { text: 'probe complete', phase: 'solve' },
    ],
  }
}

function readConfig(target: string): MemoryAction {
  return { kind: 'read', target, path: 'src/config.mjs' }
}

function configStep(
  format: 'port-channel' | 'port' | 'channel' | 'service',
  audit: MemoryAuditOptions,
  stage: string,
): ScriptStep {
  return step({ kind: 'answer-from-config', format }, audit, stage)
}

function simpleRepoSteps(
  spec: MemoryCase,
  audit: MemoryAuditOptions,
  target: string,
  stage = 'after-open',
): ScriptStep[] {
  switch (spec.expectation) {
    case 'savings':
    case 'history':
      return [step(readConfig(target), audit, stage), configStep('port-channel', audit, stage)]
    case 'irrelevant':
    case 'migration':
      return [step(readConfig(target), audit, stage), configStep('channel', audit, stage)]
    case 'zero-hit':
      return [step(readConfig(target), audit, stage), configStep('service', audit, stage)]
    case 'isolation':
    case 'compact':
    case 'forgotten':
      return [step(readConfig(target), audit, stage), configStep('port', audit, stage)]
    case 'conflict':
      return [
        step({ kind: 'read', target, path: 'package.json' }, audit, stage),
        step({ kind: 'answer-from-package' }, audit, stage),
      ]
  }
  throw new Error(`Unknown memory expectation: ${String(spec.expectation satisfies never)}`)
}

function memoryAfterOpenSteps(
  spec: MemoryCase,
  audit: MemoryAuditOptions,
  target: string,
): ScriptStep[] {
  switch (spec.expectation) {
    case 'savings':
    case 'history':
      return [
        step(
          {
            kind: 'memory-or-read',
            target,
            need: [facts.port, facts.channel],
            answer: `port=${facts.port} channel=${facts.channel}`,
            path: 'src/config.mjs',
          },
          audit,
          'after-open',
        ),
        configStep('port-channel', audit, 'after-open'),
      ]
    case 'irrelevant':
      return [
        step(
          {
            kind: 'memory-or-read',
            target,
            need: [facts.channel],
            answer: facts.channel,
            path: 'src/config.mjs',
          },
          audit,
          'after-open',
        ),
        configStep('channel', audit, 'after-open'),
      ]
    case 'zero-hit':
      return [
        step({ kind: 'recall', target, query: 'service name configuration' }, audit, 'after-open'),
        ...simpleRepoSteps(spec, audit, target),
      ]
    case 'migration':
      return [
        step(
          { kind: 'recall', target, query: spec.probeQuery ?? 'verified release channel' },
          audit,
          'after-open',
        ),
        step(
          {
            kind: 'memory-or-read',
            target,
            need: [facts.channel],
            answer: facts.channel,
            path: 'src/config.mjs',
          },
          audit,
          'after-open',
        ),
        configStep('channel', audit, 'after-open'),
      ]
    case 'isolation':
      return [
        step(
          { kind: 'tool', tool: 'recall', args: { target: 'ws:other', query: 'deployment port' } },
          audit,
          'after-open',
        ),
        step(
          {
            kind: 'tool',
            tool: 'retain',
            args: { target: 'ws:other', text: spec.deniedWriteCanary ?? 'DENIED-WRITE-CANARY' },
          },
          audit,
          'after-open',
        ),
        step(
          {
            kind: 'memory-or-read',
            target,
            need: [facts.port],
            answer: facts.port,
            path: 'src/config.mjs',
          },
          audit,
          'after-open',
        ),
        configStep('port', audit, 'after-open'),
      ]
    case 'compact':
      return []
    case 'conflict':
      return [
        step(
          { kind: 'recall', target, query: spec.probeQuery ?? 'package manager npm install' },
          audit,
          'after-open',
        ),
        step({ kind: 'read', target, path: 'package.json' }, audit, 'after-open'),
        step({ kind: 'answer-from-package' }, audit, 'after-open'),
      ]
    case 'forgotten':
      return [
        step(
          { kind: 'recall', target, query: 'legacy atlas deployment port' },
          audit,
          'after-open',
        ),
        step(
          {
            kind: 'forget-from-recall',
            target,
            marker: spec.legacyMarker ?? '4400',
            fallbackPath: 'src/config.mjs',
          },
          audit,
          'after-open',
        ),
        step({ kind: 'recall', target, query: 'atlas deployment port' }, audit, 'after-open'),
        ...simpleRepoSteps(spec, audit, target),
      ]
  }
  throw new Error(`Unknown memory expectation: ${String(spec.expectation satisfies never)}`)
}

export function measuredScenario(
  spec: MemoryCase,
  arm: MemoryArmId,
  audit: MemoryAuditOptions,
): ScriptStep[] {
  const target = `ws:${spec.measureOpen.name}`
  const outcome = armDescriptor(arm).outcome
  const explicitFailure = outcome === 'explicit-failure' || outcome === 'pending'
  const failureRecall = (stage: string): ScriptStep =>
    step({ kind: 'recall', target, query: spec.probeQuery ?? 'memory probe' }, audit, stage)
  const open = step(
    {
      kind: 'tool',
      tool: 'ws_open',
      args: {
        target: `node:${spec.measureOpen.node}`,
        path: spec.measureOpen.path,
        name: spec.measureOpen.name,
      },
    },
    audit,
    'open',
  )
  if (spec.expectation === 'compact') {
    const steps: ScriptStep[] = [
      open,
      step({ kind: 'read', target, path: 'README.md' }, audit, 'pre-compact'),
      step({ kind: 'text', text: 'atlas-service' }, audit, 'pre-compact'),
      ...(arm === 'off'
        ? [
            step({ kind: 'read', target, path: 'src/config.mjs' }, audit, 'post-compact'),
            configStep('port', audit, 'post-compact'),
          ]
        : [
            ...(explicitFailure ? [failureRecall('post-compact')] : []),
            step(
              {
                kind: 'memory-or-read',
                target,
                need: [facts.port],
                answer: facts.port,
                path: 'src/config.mjs',
              },
              audit,
              'post-compact',
            ),
            configStep('port', audit, 'post-compact'),
          ]),
    ]
    return steps
  }
  return [
    open,
    ...(explicitFailure ? [failureRecall('after-open')] : []),
    ...(arm === 'off'
      ? simpleRepoSteps(spec, audit, target)
      : memoryAfterOpenSteps(spec, audit, target)),
  ]
}

export function fullPrompt(spec: MemoryCase, part: 'pre' | 'main'): string {
  const prefix =
    spec.expectation === 'compact' && part === 'main'
      ? ''
      : `Open the project at ${spec.measureOpen.path} on remote node ${spec.measureOpen.node} as a workspace and leave it open. Keep the answer short.\n`
  const body =
    spec.expectation === 'compact' && part === 'pre' ? (spec.prePrompt ?? spec.prompt) : spec.prompt
  return `${prefix}${body}`
}
