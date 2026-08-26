/**
 * Delegation route fidelity: a spawn child inherits the parent's reasoning
 * effort alongside its provider/model route (endpoints that reject requests
 * without an explicit thinking parameter), and an errored child run surfaces
 * the terminal failure message as the result diagnostic instead of leaving
 * consumers with only the bare stop-reason headline.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { resolveChildAgentOptions } from '../../subagent/src/child-agent.ts'
import { startInProcessRun } from '../src/index.ts'

type Script = ConstructorParameters<typeof MockAdapter>[0]

const contexts: Context[] = []
let workspace: string

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), 'dsh-effort-')))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  await rm(workspace, { recursive: true, force: true })
})

function errorResponse(message: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'error', failure: { message, code: 'INVALID_REQUEST' } } },
  ]
}

async function setupEffort(script: Script): Promise<{ parent: Agent }> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script, {
    efforts: [
      { id: ReasoningEffortId('low'), name: 'Low' },
      { id: ReasoningEffortId('high'), name: 'High' },
      { id: ReasoningEffortId('max'), name: 'Max' },
    ],
  }))
  const parent = ctx.agentLoop.create(
    SessionId('parent'),
    { provider: 'mock', model: 'mock', reasoningEffort: ReasoningEffortId('max') },
    { cwd: workspace },
  )
  return { parent }
}

function spawnRequest(parent: Agent, promptText: string) {
  return {
    label: 'child task',
    prompt: [{ type: 'text' as const, text: promptText }],
    parent,
    signal: new AbortController().signal,
    descriptor: snapshotSubagentDescriptor({
      mode: 'one-shot',
      provider: 'spawn',
      label: 'child task',
    }),
  }
}

describe('delegation effort and diagnostics', () => {
  it('resolveChildAgentOptions inherits the parent reasoning effort with its route', () => {
    const parent = {
      options: { provider: 'glm', model: 'glm-5.3-flash', maxTokens: 150000, reasoningEffort: 'max' },
    } as Agent
    expect(resolveChildAgentOptions(parent, undefined, 1)).toEqual({
      provider: 'glm',
      model: 'glm-5.3-flash',
      maxTokens: 150000,
      reasoningEffort: 'max',
      subagentDepth: 1,
    })
    const plainParent = { options: { provider: 'p', model: 'm' } } as Agent
    expect(resolveChildAgentOptions(plainParent, undefined, 2)).not.toHaveProperty('reasoningEffort')
  })

  it('stamps the inherited effort onto the child request header', async () => {
    const script: Script = [textResponse('child done')]
    const { parent } = await setupEffort(script)
    const run = await startInProcessRun(spawnRequest(parent, 'child task'), {})
    try {
      const result = await run.result
      const child = run.localAgent as Agent
      expect(result.stopReason).toBe('completed')
      const request = child.session.events.find(
        (event): event is SessionEvent<'request/header'> => event.type === 'request/header',
      )
      expect(request?.data.header.config).toMatchObject({ reasoningEffort: 'max' })
    } finally {
      await run.dispose()
    }
  })

  it('surfaces an errored child turn failure as the result diagnostic', async () => {
    const failure = '400: {"code":"1210","message":"This model always engages in thinking"}'
    const script: Script = [errorResponse(failure)]
    const { parent } = await setupEffort(script)
    const run = await startInProcessRun(spawnRequest(parent, 'child task'), {})
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.diagnostic).toBe(failure)
    } finally {
      await run.dispose()
    }
  })
})
