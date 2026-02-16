import { describe, expect, it } from 'vitest';
import { createId, isCuid } from '@paralleldrive/cuid2';
import {
    mapCodexMcpMessageToSessionEnvelopes,
    mapCodexProcessorMessageToSessionEnvelopes,
} from '../utils/sessionProtocolMapper';

describe('mapCodexMcpMessageToSessionEnvelopes', () => {
    it('starts and ends turns for task lifecycle events', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, { currentTurnId: null });

        expect(started.envelopes).toHaveLength(1);
        expect(started.envelopes[0].ev.t).toBe('turn-start');
        expect(started.envelopes[0].turn).toBe(started.currentTurnId);
        expect(started.envelopes[0].turn).not.toBe(started.envelopes[0].id);

        const ended = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, { currentTurnId: started.currentTurnId });
        expect(ended.envelopes).toHaveLength(1);
        expect(ended.envelopes[0].ev.t).toBe('turn-end');
        if (ended.envelopes[0].ev.t === 'turn-end') {
            expect(ended.envelopes[0].ev.status).toBe('completed');
        }
        expect(ended.envelopes[0].turn).toBe(started.currentTurnId);
        expect(ended.currentTurnId).toBeNull();
    });

    it('maps abort lifecycle with cancelled turn-end status', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'turn_aborted' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].ev).toEqual({
            t: 'turn-end',
            status: 'cancelled',
        });
        expect(result.currentTurnId).toBeNull();
    });

    it('maps agent text messages with turn context', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'hello' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].turn).toBe('turn-1');
        expect(result.envelopes[0].ev).toEqual({ t: 'text', text: 'hello' });
    });

    it('auto-starts turn for agent messages when task_started is missing', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'hello without lifecycle start' },
            { currentTurnId: null }
        );

        expect(result.currentTurnId).not.toBeNull();
        expect(result.envelopes).toHaveLength(2);
        expect(result.envelopes[0].ev.t).toBe('turn-start');
        expect(result.envelopes[1].ev).toEqual({ t: 'text', text: 'hello without lifecycle start' });
        expect(result.envelopes[1].turn).toBe(result.currentTurnId);
    });

    it('buffers assistant deltas and flushes them when task completes', () => {
        const buffered = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message_delta', delta: 'partial response' },
            { currentTurnId: 'turn-1' }
        );

        expect(buffered.envelopes).toHaveLength(0);
        expect(buffered.pendingAgentText).toBe('partial response');

        const completed = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            {
                currentTurnId: buffered.currentTurnId,
                startedSubagents: buffered.startedSubagents,
                activeSubagents: buffered.activeSubagents,
                providerSubagentToSessionSubagent: buffered.providerSubagentToSessionSubagent,
                pendingAgentText: buffered.pendingAgentText,
                pendingAgentSubagent: buffered.pendingAgentSubagent,
                streamedAgentText: buffered.streamedAgentText,
                pendingAgentDeltaSource: buffered.pendingAgentDeltaSource,
            }
        );

        expect(completed.envelopes).toHaveLength(2);
        expect(completed.envelopes[0].ev).toEqual({ t: 'text', text: 'partial response' });
        expect(completed.envelopes[1].ev).toEqual({ t: 'turn-end', status: 'completed' });
        expect(completed.currentTurnId).toBeNull();
    });

    it('streams large assistant deltas and suppresses duplicate final agent_message', () => {
        const largeDelta = 'x'.repeat(400);
        const streamed = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message_delta', delta: largeDelta },
            { currentTurnId: 'turn-1' }
        );

        expect(streamed.envelopes).toHaveLength(1);
        expect(streamed.envelopes[0].ev).toEqual({ t: 'text', text: largeDelta });
        expect(streamed.streamedAgentText).toBe(true);

        const finalMessage = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: largeDelta },
            {
                currentTurnId: streamed.currentTurnId,
                startedSubagents: streamed.startedSubagents,
                activeSubagents: streamed.activeSubagents,
                providerSubagentToSessionSubagent: streamed.providerSubagentToSessionSubagent,
                pendingAgentText: streamed.pendingAgentText,
                pendingAgentSubagent: streamed.pendingAgentSubagent,
                streamedAgentText: streamed.streamedAgentText,
                pendingAgentDeltaSource: streamed.pendingAgentDeltaSource,
            }
        );

        expect(finalMessage.envelopes).toHaveLength(0);
        expect(finalMessage.streamedAgentText).toBe(false);
    });

    it('ignores legacy deltas when content deltas are present for the same message', () => {
        const withContentDelta = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message_content_delta', delta: 'セッション' },
            { currentTurnId: 'turn-1' }
        );

        const withDuplicatedLegacyDelta = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message_delta', delta: 'セッション' },
            {
                currentTurnId: withContentDelta.currentTurnId,
                startedSubagents: withContentDelta.startedSubagents,
                activeSubagents: withContentDelta.activeSubagents,
                providerSubagentToSessionSubagent: withContentDelta.providerSubagentToSessionSubagent,
                pendingAgentText: withContentDelta.pendingAgentText,
                pendingAgentSubagent: withContentDelta.pendingAgentSubagent,
                streamedAgentText: withContentDelta.streamedAgentText,
                pendingAgentDeltaSource: withContentDelta.pendingAgentDeltaSource,
            }
        );

        expect(withDuplicatedLegacyDelta.envelopes).toHaveLength(0);
        expect(withDuplicatedLegacyDelta.pendingAgentText).toBe('セッション');

        const completed = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            {
                currentTurnId: withDuplicatedLegacyDelta.currentTurnId,
                startedSubagents: withDuplicatedLegacyDelta.startedSubagents,
                activeSubagents: withDuplicatedLegacyDelta.activeSubagents,
                providerSubagentToSessionSubagent: withDuplicatedLegacyDelta.providerSubagentToSessionSubagent,
                pendingAgentText: withDuplicatedLegacyDelta.pendingAgentText,
                pendingAgentSubagent: withDuplicatedLegacyDelta.pendingAgentSubagent,
                streamedAgentText: withDuplicatedLegacyDelta.streamedAgentText,
                pendingAgentDeltaSource: withDuplicatedLegacyDelta.pendingAgentDeltaSource,
            }
        );

        expect(completed.envelopes).toHaveLength(2);
        expect(completed.envelopes[0].ev).toEqual({ t: 'text', text: 'セッション' });
        expect(completed.envelopes[1].ev).toEqual({ t: 'turn-end', status: 'completed' });
    });

    it('ignores content deltas when legacy deltas were already consumed for the same message', () => {
        const withLegacyDelta = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message_delta', delta: 'セッション' },
            { currentTurnId: 'turn-1' }
        );

        const withDuplicatedContentDelta = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message_content_delta', delta: 'セッション' },
            {
                currentTurnId: withLegacyDelta.currentTurnId,
                startedSubagents: withLegacyDelta.startedSubagents,
                activeSubagents: withLegacyDelta.activeSubagents,
                providerSubagentToSessionSubagent: withLegacyDelta.providerSubagentToSessionSubagent,
                pendingAgentText: withLegacyDelta.pendingAgentText,
                pendingAgentSubagent: withLegacyDelta.pendingAgentSubagent,
                streamedAgentText: withLegacyDelta.streamedAgentText,
                pendingAgentDeltaSource: withLegacyDelta.pendingAgentDeltaSource,
            }
        );

        expect(withDuplicatedContentDelta.envelopes).toHaveLength(0);
        expect(withDuplicatedContentDelta.pendingAgentText).toBe('セッション');

        const completed = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            {
                currentTurnId: withDuplicatedContentDelta.currentTurnId,
                startedSubagents: withDuplicatedContentDelta.startedSubagents,
                activeSubagents: withDuplicatedContentDelta.activeSubagents,
                providerSubagentToSessionSubagent: withDuplicatedContentDelta.providerSubagentToSessionSubagent,
                pendingAgentText: withDuplicatedContentDelta.pendingAgentText,
                pendingAgentSubagent: withDuplicatedContentDelta.pendingAgentSubagent,
                streamedAgentText: withDuplicatedContentDelta.streamedAgentText,
                pendingAgentDeltaSource: withDuplicatedContentDelta.pendingAgentDeltaSource,
            }
        );

        expect(completed.envelopes).toHaveLength(2);
        expect(completed.envelopes[0].ev).toEqual({ t: 'text', text: 'セッション' });
        expect(completed.envelopes[1].ev).toEqual({ t: 'turn-end', status: 'completed' });
    });

    it('maps parent call linkage to subagent field', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'subagent hello', parent_call_id: 'parent-call-1' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(2);
        const subagent = result.envelopes[1].subagent;
        expect(typeof subagent).toBe('string');
        expect(isCuid(subagent!)).toBe(true);
        expect(result.envelopes[0]).toMatchObject({
            subagent,
            ev: { t: 'start' },
        });
        expect(subagent).not.toBe('parent-call-1');
    });

    it('emits stop for active subagents before turn-end', () => {
        const subagent = createId();
        const activeSubagents = new Set<string>([subagent]);
        const startedSubagents = new Set<string>([subagent]);
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            { currentTurnId: 'turn-1', activeSubagents, startedSubagents }
        );

        expect(result.envelopes).toHaveLength(2);
        expect(result.envelopes[0]).toMatchObject({
            subagent,
            ev: { t: 'stop' },
        });
        expect(result.envelopes[1].ev).toEqual({
            t: 'turn-end',
            status: 'completed',
        });
    });

    it('maps exec command begin to tool-call-start', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'exec_command_begin',
                call_id: 'call-1',
                command: 'ls -la',
                cwd: '/tmp',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        const envelope = result.envelopes[0];
        expect(envelope.ev.t).toBe('tool-call-start');
        if (envelope.ev.t === 'tool-call-start') {
            expect(envelope.ev.call).toBe('call-1');
            expect(envelope.ev.name).toBe('CodexBash');
            expect(envelope.ev.title).toContain('Run `ls -la`');
            expect(envelope.ev.args).toEqual({ command: 'ls -la', cwd: '/tmp' });
        }
    });

    it('maps MCP tool call begin to tool-call-start', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'mcp_tool_call_begin',
                call_id: 'call-mcp-1',
                invocation: {
                    server: 'notion',
                    tool: 'API-query-data-source',
                    arguments: {
                        data_source_id: 'db-1',
                        page_size: 100,
                    },
                },
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        const envelope = result.envelopes[0];
        expect(envelope.ev.t).toBe('tool-call-start');
        if (envelope.ev.t === 'tool-call-start') {
            expect(envelope.ev.call).toBe('call-mcp-1');
            expect(envelope.ev.name).toBe('MCP:notion/API-query-data-source');
            expect(envelope.ev.title).toBe('notion.API-query-data-source');
            expect(envelope.ev.args).toEqual({
                server: 'notion',
                tool: 'API-query-data-source',
                data_source_id: 'db-1',
                page_size: 100,
            });
        }
    });

    it('maps MCP tool call end to tool-call-end', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'mcp_tool_call_end',
                call_id: 'call-mcp-2',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].ev).toEqual({
            t: 'tool-call-end',
            call: 'call-mcp-2',
        });
    });

    it('skips happy MCP tool call begin logs', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'mcp_tool_call_begin',
                call_id: 'call-happy-1',
                invocation: {
                    server: 'happy',
                    tool: 'change_title',
                    arguments: {
                        title: 'foo',
                    },
                },
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(0);
    });

    it('skips happy MCP tool call end logs', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'mcp_tool_call_end',
                call_id: 'call-happy-2',
                invocation: {
                    server: 'happy',
                    tool: 'change_title',
                    arguments: {
                        title: 'foo',
                    },
                },
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(0);
    });

    it('skips token_count messages', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'token_count', total_tokens: 10 },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(0);
        expect(result.currentTurnId).toBe('turn-1');
    });
});

describe('mapCodexProcessorMessageToSessionEnvelopes', () => {
    it('maps reasoning tool lifecycle to start/text/end session events', () => {
        const startEvents = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call',
            callId: 'reasoning-1',
            name: 'CodexReasoning',
            input: { title: 'Plan changes' },
            id: 'legacy-id-1',
        }, { currentTurnId: 'turn-1' });

        expect(startEvents.currentTurnId).toBe('turn-1');
        expect(startEvents.envelopes).toHaveLength(1);
        expect(startEvents.envelopes[0].ev.t).toBe('tool-call-start');

        const endEvents = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call-result',
            callId: 'reasoning-1',
            output: { content: 'Step 1, Step 2', status: 'completed' },
            id: 'legacy-id-2',
        }, { currentTurnId: 'turn-1' });

        expect(endEvents.currentTurnId).toBe('turn-1');
        expect(endEvents.envelopes).toHaveLength(2);
        expect(endEvents.envelopes[0].ev.t).toBe('text');
        if (endEvents.envelopes[0].ev.t === 'text') {
            expect(endEvents.envelopes[0].ev.thinking).toBe(true);
        }
        expect(endEvents.envelopes[1].ev).toEqual({ t: 'tool-call-end', call: 'reasoning-1' });
    });

    it('maps reasoning text to thinking text event', () => {
        const events = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'reasoning',
            message: 'Working through options',
            id: 'legacy-id-3',
        }, { currentTurnId: 'turn-1' });

        expect(events.currentTurnId).toBe('turn-1');
        expect(events.envelopes).toHaveLength(1);
        expect(events.envelopes[0].ev).toEqual({
            t: 'text',
            text: 'Working through options',
            thinking: true,
        });
    });

    it('auto-starts turn for processor reasoning output when current turn is missing', () => {
        const events = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'reasoning',
            message: 'thinking without task_started',
            id: 'legacy-id-4',
        }, { currentTurnId: null });

        expect(events.currentTurnId).not.toBeNull();
        expect(events.envelopes).toHaveLength(2);
        expect(events.envelopes[0].ev.t).toBe('turn-start');
        expect(events.envelopes[1].ev).toEqual({
            t: 'text',
            text: 'thinking without task_started',
            thinking: true,
        });
        expect(events.envelopes[1].turn).toBe(events.currentTurnId);
    });
});
