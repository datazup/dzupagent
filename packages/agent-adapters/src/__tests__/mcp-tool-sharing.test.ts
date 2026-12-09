import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createEventBus } from '@dzupagent/core'
import type { DzupEvent, DzupEventBus } from '@dzupagent/core'

import { MCPToolSharingBridge } from '../mcp/mcp-tool-sharing.js'
import type { SharedTool } from '../mcp/mcp-tool-sharing.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createSharedTool(
  name: string,
  sourceProvider?: 'claude' | 'codex' | 'gemini' | 'qwen' | 'crush',
): SharedTool {
  return {
    name,
    description: `Description for ${name}`,
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string' } },
    },
    sourceProvider,
    handler: async (args: Record<string, unknown>) =>
      `Result from ${name}: ${JSON.stringify(args)}`,
  }
}

function collectBusEvents(bus: DzupEventBus): DzupEvent[] {
  const events: DzupEvent[] = []
  bus.onAny((e) => { events.push(e) })
  return events
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MCPToolSharingBridge', () => {
  let bridge: MCPToolSharingBridge
  let bus: DzupEventBus
  let emitted: DzupEvent[]

  beforeEach(() => {
    bus = createEventBus()
    emitted = collectBusEvents(bus)
    bridge = new MCPToolSharingBridge({ eventBus: bus })
  })

  describe('registerTool', () => {
    it('registers a tool that appears in listTools', () => {
      const tool = createSharedTool('my-tool', 'claude')

      bridge.registerTool(tool)

      expect(bridge.listTools()).toEqual(['my-tool'])
    })
  })

  describe('registerTools', () => {
    it('registers multiple tools at once', () => {
      const tools = [
        createSharedTool('tool-a', 'claude'),
        createSharedTool('tool-b', 'codex'),
      ]

      bridge.registerTools(tools)

      expect(bridge.listTools()).toEqual(['tool-a', 'tool-b'])
    })
  })

  describe('unregisterTool', () => {
    it('removes a registered tool and returns true', () => {
      bridge.registerTool(createSharedTool('tool-a'))

      const result = bridge.unregisterTool('tool-a')

      expect(result).toBe(true)
      expect(bridge.listTools()).toEqual([])
    })

    it('returns false for unknown tool', () => {
      const result = bridge.unregisterTool('non-existent')

      expect(result).toBe(false)
    })
  })

  describe('getServerConfig', () => {
    it('returns server name and tool descriptors', () => {
      bridge.registerTool(createSharedTool('tool-a', 'claude'))

      const config = bridge.getServerConfig()

      expect(config.name).toBe('dzupagent-tools')
      expect(config.tools).toHaveLength(1)
      expect(config.tools[0]!.name).toBe('tool-a')
    })

    it('uses custom server name', () => {
      const customBridge = new MCPToolSharingBridge({
        serverName: 'custom-server',
      })

      const config = customBridge.getServerConfig()

      expect(config.name).toBe('custom-server')
    })
  })

  describe('buildAdapterToolConfig', () => {
    it.each(['pi', 'opencode', 'cline'] as const)('rejects unimplemented %s sharing without advertising a fallback', (provider) => {
      expect(() => bridge.buildAdapterToolConfig(provider)).toThrow('MCP tool sharing is not implemented')
      expect(bridge.getProviderObservability(provider)).toBeNull()
    })
    beforeEach(() => {
      bridge.registerTool(createSharedTool('tool-a', 'claude'))
      bridge.registerTool(createSharedTool('tool-b', 'codex'))
    })

    it('returns mcpServers shape for claude', () => {
      const config = bridge.buildAdapterToolConfig('claude')

      expect('mcpServers' in config).toBe(true)
      const claudeConfig = config as { mcpServers: Record<string, unknown> }
      const server = claudeConfig.mcpServers['dzupagent-tools'] as {
        type: string
        tools: Array<{ name: string }>
        handler: (req: unknown) => Promise<unknown>
      }
      expect(server.type).toBe('in-process')
      expect(server.tools).toHaveLength(2)
      expect(server.tools[0]!.name).toBe('tool-a')
      expect(typeof server.handler).toBe('function')
    })

    it('returns dynamicTools shape for codex', () => {
      const config = bridge.buildAdapterToolConfig('codex')

      expect('dynamicTools' in config).toBe(true)
      const codexConfig = config as {
        dynamicTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
      }
      expect(codexConfig.dynamicTools).toHaveLength(2)
      expect(codexConfig.dynamicTools[0]!.name).toBe('tool-a')
      expect(codexConfig.dynamicTools[1]!.name).toBe('tool-b')
    })

    it('returns systemPromptTools string for gemini', () => {
      const config = bridge.buildAdapterToolConfig('gemini')

      expect('systemPromptTools' in config).toBe(true)
      const cliConfig = config as { systemPromptTools: string }
      expect(cliConfig.systemPromptTools).toContain('Tool: tool-a')
      expect(cliConfig.systemPromptTools).toContain('Tool: tool-b')
      expect(cliConfig.systemPromptTools).toContain('Description: Description for tool-a')
    })

    it('returns systemPromptTools for qwen and crush too', () => {
      const qwenConfig = bridge.buildAdapterToolConfig('qwen')
      const crushConfig = bridge.buildAdapterToolConfig('crush')

      expect('systemPromptTools' in qwenConfig).toBe(true)
      expect('systemPromptTools' in crushConfig).toBe(true)
    })

    it('does not project shared tools into the ACP transport', () => {
      expect(() => bridge.buildAdapterToolConfig('acp')).toThrow('MCP tool sharing is not implemented for acp')
    })

    describe('mcpMode discriminator', () => {
      let warnSpy: ReturnType<typeof vi.spyOn>

      beforeEach(() => {
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      })

      afterEach(() => {
        warnSpy.mockRestore()
      })

      it('marks claude config as native MCP', () => {
        const config = bridge.buildAdapterToolConfig('claude')

        expect(config.mcpMode).toBe('native')
      })

      it('marks codex config as native MCP (dynamic tools)', () => {
        const config = bridge.buildAdapterToolConfig('codex')

        expect(config.mcpMode).toBe('native')
      })

      it('does not warn for native providers', () => {
        bridge.buildAdapterToolConfig('claude')
        bridge.buildAdapterToolConfig('codex')

        expect(warnSpy).not.toHaveBeenCalled()
      })

      it('distinguishes measured native zero from unavailable fallback invocations', () => {
        bridge.buildAdapterToolConfig('codex')
        bridge.buildAdapterToolConfig('gemini')

        expect(bridge.getProviderObservability('codex')).toEqual({
          providerId: 'codex',
          mode: 'native',
          invocationCount: 0,
        })
        expect(bridge.getProviderObservability('gemini')).toEqual({
          providerId: 'gemini',
          mode: 'system-prompt-fallback',
          invocationCount: null,
        })
      })

      it.each(['gemini', 'qwen', 'goose', 'crush'] as const)(
        'marks %s config as system-prompt-fallback',
        (providerId) => {
          const config = bridge.buildAdapterToolConfig(providerId)

          expect(config.mcpMode).toBe('system-prompt-fallback')
        },
      )

      it('warns when falling back to system-prompt injection', () => {
        bridge.buildAdapterToolConfig('gemini')

        expect(warnSpy).toHaveBeenCalledTimes(1)
        const message = String(warnSpy.mock.calls[0]![0])
        expect(message).toContain('[MCPToolSharingBridge]')
        expect(message).toContain('gemini')
        expect(message).toContain('system-prompt-fallback')
      })
    })
  })

  describe('handleRequest', () => {
    it('delegates tools/list to internal MCP server', async () => {
      bridge.registerTool(createSharedTool('my-tool', 'claude'))

      const response = (await bridge.handleRequest({
        jsonrpc: '2.0',
        id: '1',
        method: 'tools/list',
      })) as { jsonrpc: string; id: string; result?: { tools: Array<{ name: string }> } }

      expect(response.jsonrpc).toBe('2.0')
      expect(response.id).toBe('1')
      expect(response.result?.tools).toHaveLength(1)
      expect(response.result?.tools[0]!.name).toBe('my-tool')
    })

    it('delegates tools/call to internal MCP server', async () => {
      bridge.registerTool(createSharedTool('my-tool', 'claude'))

      const response = (await bridge.handleRequest({
        jsonrpc: '2.0',
        id: '2',
        method: 'tools/call',
        params: { name: 'my-tool', arguments: { input: 'test' } },
      })) as { result?: { content: Array<{ text: string }> } }

      expect(response.result?.content[0]!.text).toContain('Result from my-tool')
    })

    it('counts invocations inside the Claude in-process host path', async () => {
      bridge.registerTool(createSharedTool('my-tool', 'claude'))
      const config = bridge.buildAdapterToolConfig('claude') as {
        mcpServers: Record<string, { handler: (request: unknown) => Promise<unknown> }>
      }
      const handler = config.mcpServers['dzupagent-tools']!.handler

      await handler({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })
      await handler({
        jsonrpc: '2.0',
        id: 'call',
        method: 'tools/call',
        params: { name: 'my-tool', arguments: { input: 'host' } },
      })

      expect(bridge.getProviderObservability('claude')).toMatchObject({
        mode: 'native',
        invocationCount: 1,
      })
    })

    it('counts invocations inside the Codex dynamic-tool host path', async () => {
      bridge.registerTool(createSharedTool('my-tool', 'codex'))
      const config = bridge.buildAdapterToolConfig('codex') as {
        dynamicTools: Array<{ handler: (args: Record<string, unknown>) => Promise<string> }>
      }

      await expect(config.dynamicTools[0]!.handler({ input: 'host' })).resolves.toContain(
        'Result from my-tool',
      )
      expect(bridge.getProviderObservability('codex')).toMatchObject({
        mode: 'native',
        invocationCount: 1,
      })
    })
  })

  describe('getStats', () => {
    it('returns correct breakdown by source provider', () => {
      bridge.registerTool(createSharedTool('tool-a', 'claude'))
      bridge.registerTool(createSharedTool('tool-b', 'claude'))
      bridge.registerTool(createSharedTool('tool-c', 'codex'))
      bridge.registerTool(createSharedTool('tool-d'))

      const stats = bridge.getStats()

      expect(stats.totalTools).toBe(4)
      expect(stats.toolsBySource['claude']).toBe(2)
      expect(stats.toolsBySource['codex']).toBe(1)
      expect(stats.toolsBySource['unknown']).toBe(1)
      expect(stats.toolNames).toEqual(['tool-a', 'tool-b', 'tool-c', 'tool-d'])
    })

    it('returns empty stats when no tools registered', () => {
      const stats = bridge.getStats()

      expect(stats.totalTools).toBe(0)
      expect(stats.toolsBySource).toEqual({})
      expect(stats.toolNames).toEqual([])
    })
  })

  describe('listTools', () => {
    it('returns names of all registered tools', () => {
      bridge.registerTools([
        createSharedTool('alpha'),
        createSharedTool('beta'),
        createSharedTool('gamma'),
      ])

      expect(bridge.listTools()).toEqual(['alpha', 'beta', 'gamma'])
    })
  })

  describe('clear', () => {
    it('removes all registered tools', () => {
      bridge.registerTools([
        createSharedTool('tool-a'),
        createSharedTool('tool-b'),
      ])

      bridge.clear()

      expect(bridge.listTools()).toEqual([])
      expect(bridge.getStats().totalTools).toBe(0)
    })
  })

  describe('event emission', () => {
    it('emits mcp:connected events on registerTool', () => {
      bridge.registerTool(createSharedTool('my-tool', 'claude'))

      const mcpEvents = emitted.filter(
        (e) => e.type === ('mcp:connected' as string),
      )
      expect(mcpEvents).toHaveLength(1)

      const event = mcpEvents[0] as DzupEvent & {
        serverName?: string
        toolCount?: number
      }
      expect(event['serverName']).toBeDefined()
      expect(event['toolCount']).toBeGreaterThanOrEqual(1)
    })

    it('emits one event per tool when registerTools is called', () => {
      bridge.registerTools([
        createSharedTool('tool-a', 'claude'),
        createSharedTool('tool-b', 'codex'),
      ])

      const mcpEvents = emitted.filter(
        (e) => e.type === ('mcp:connected' as string),
      )
      expect(mcpEvents).toHaveLength(2)
    })

    it('does not throw when no event bus is configured', () => {
      const bridgeNoEvents = new MCPToolSharingBridge()

      expect(() =>
        bridgeNoEvents.registerTool(createSharedTool('tool-a')),
      ).not.toThrow()
    })
  })
})
