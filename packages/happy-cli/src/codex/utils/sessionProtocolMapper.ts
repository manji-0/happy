import { randomUUID } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import type { ReasoningOutput } from './reasoningProcessor';
import type { DiffToolCall, DiffToolResult } from './diffProcessor';
import { createEnvelope, type CreateEnvelopeOptions, type SessionEnvelope } from '@slopus/happy-wire';

export type CodexTurnState = {
    currentTurnId: string | null;
    startedSubagents?: Set<string>;
    activeSubagents?: Set<string>;
    providerSubagentToSessionSubagent?: Map<string, string>;
    pendingAgentText?: string;
    pendingAgentSubagent?: string | null;
    streamedAgentText?: boolean;
    pendingAgentDeltaSource?: 'none' | 'legacy' | 'content';
};

type CodexMapperResult = {
    currentTurnId: string | null;
    startedSubagents: Set<string>;
    activeSubagents: Set<string>;
    providerSubagentToSessionSubagent: Map<string, string>;
    pendingAgentText: string;
    pendingAgentSubagent: string | null;
    streamedAgentText: boolean;
    pendingAgentDeltaSource: 'none' | 'legacy' | 'content';
    envelopes: SessionEnvelope[];
};

type CodexProcessorMapperResult = {
    currentTurnId: string | null;
    envelopes: SessionEnvelope[];
};

type LegacyToolLikeMessage = {
    type: 'tool-call' | 'tool-call-result';
    callId: string;
    name?: string;
    input?: unknown;
    output?: {
        content?: string;
        status?: 'completed' | 'canceled';
    };
};

type TurnEndStatus = 'completed' | 'failed' | 'cancelled';

function getStartedSubagents(state: CodexTurnState): Set<string> {
    return state.startedSubagents ?? new Set<string>();
}

function getActiveSubagents(state: CodexTurnState): Set<string> {
    return state.activeSubagents ?? new Set<string>();
}

function getProviderSubagentToSessionSubagent(state: CodexTurnState): Map<string, string> {
    return state.providerSubagentToSessionSubagent ?? new Map<string, string>();
}

function getPendingAgentText(state: CodexTurnState): string {
    return state.pendingAgentText ?? '';
}

function getPendingAgentSubagent(state: CodexTurnState): string | null {
    return state.pendingAgentSubagent ?? null;
}

function getStreamedAgentText(state: CodexTurnState): boolean {
    return state.streamedAgentText ?? false;
}

function getPendingAgentDeltaSource(state: CodexTurnState): 'none' | 'legacy' | 'content' {
    return state.pendingAgentDeltaSource ?? 'none';
}

function maybeEmitSubagentStart(
    subagent: string | undefined,
    opts: CreateEnvelopeOptions,
    startedSubagents: Set<string>,
    activeSubagents: Set<string>,
    envelopes: SessionEnvelope[],
): void {
    if (!subagent || startedSubagents.has(subagent)) {
        return;
    }

    envelopes.push(createEnvelope('agent', { t: 'start' }, { ...opts, subagent }));
    startedSubagents.add(subagent);
    activeSubagents.add(subagent);
}

function emitSubagentStops(
    opts: CreateEnvelopeOptions,
    startedSubagents: Set<string>,
    activeSubagents: Set<string>,
): SessionEnvelope[] {
    const envelopes: SessionEnvelope[] = [];
    for (const subagent of activeSubagents) {
        envelopes.push(createEnvelope('agent', { t: 'stop' }, { ...opts, subagent }));
    }
    activeSubagents.clear();
    startedSubagents.clear();
    return envelopes;
}

function buildEnvelopeOptions(currentTurnId: string | null, subagent?: string): CreateEnvelopeOptions {
    return {
        ...(currentTurnId ? { turn: currentTurnId } : {}),
        ...(subagent ? { subagent } : {}),
    };
}

function pickProviderSubagent(message: Record<string, unknown>): string | undefined {
    const candidates = [message.subagent, message.parent_call_id, message.parentCallId];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.length > 0) {
            return candidate;
        }
    }
    return undefined;
}

function resolveSessionSubagent(
    message: Record<string, unknown>,
    providerSubagentToSessionSubagent: Map<string, string>,
): string | undefined {
    const providerSubagent = pickProviderSubagent(message);
    if (!providerSubagent) {
        return undefined;
    }

    const existing = providerSubagentToSessionSubagent.get(providerSubagent);
    if (existing) {
        return existing;
    }

    const created = createId();
    providerSubagentToSessionSubagent.set(providerSubagent, created);
    return created;
}

function pickCallId(message: Record<string, unknown>): string {
    const callId = message.call_id ?? message.callId;
    if (typeof callId === 'string' && callId.length > 0) {
        return callId;
    }
    return randomUUID();
}

function asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    return value as Record<string, unknown>;
}

function summarizeCommand(command: unknown): string | null {
    if (typeof command === 'string' && command.trim().length > 0) {
        return command;
    }
    if (Array.isArray(command)) {
        const cmd = command.map(v => String(v)).join(' ').trim();
        return cmd.length > 0 ? cmd : null;
    }
    return null;
}

function commandToTitle(command: string | null): string {
    if (!command) {
        return 'Run command';
    }
    const short = command.length > 80 ? `${command.slice(0, 77)}...` : command;
    return `Run \`${short}\``;
}

function patchDescription(changes: unknown): string {
    if (!changes || typeof changes !== 'object') {
        return 'Applying patch';
    }
    const fileCount = Object.keys(changes as Record<string, unknown>).length;
    if (fileCount === 1) {
        return 'Applying patch to 1 file';
    }
    return `Applying patch to ${fileCount} files`;
}

function pickTurnEndStatus(message: Record<string, unknown>, type: unknown): TurnEndStatus {
    const rawStatus = message.status;
    if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'cancelled') {
        return rawStatus;
    }
    if (rawStatus === 'canceled') {
        return 'cancelled';
    }

    // Abort events are treated as cancelled unless they explicitly look like failures.
    if (type === 'turn_aborted') {
        const reason = message.reason;
        const error = message.error;
        if ((typeof reason === 'string' && /(fail|error)/i.test(reason))
            || (typeof error === 'string' && error.length > 0)
            || (error !== undefined && error !== null && typeof error === 'object')) {
            return 'failed';
        }
        return 'cancelled';
    }

    if (message.error !== undefined && message.error !== null) {
        return 'failed';
    }

    return 'completed';
}

function ensureTurn(currentTurnId: string | null, envelopes: SessionEnvelope[]): string {
    if (currentTurnId) {
        return currentTurnId;
    }

    const turnId = createId();
    envelopes.push(createEnvelope('agent', { t: 'turn-start' }, { turn: turnId }));
    return turnId;
}

const AGENT_DELTA_FLUSH_THRESHOLD = 320;

export function mapCodexMcpMessageToSessionEnvelopes(message: Record<string, unknown>, state: CodexTurnState): CodexMapperResult {
    const type = message.type;
    const startedSubagents = getStartedSubagents(state);
    const activeSubagents = getActiveSubagents(state);
    const providerSubagentToSessionSubagent = getProviderSubagentToSessionSubagent(state);
    let currentTurnId = state.currentTurnId;
    let pendingAgentText = getPendingAgentText(state);
    let pendingAgentSubagent = getPendingAgentSubagent(state);
    let streamedAgentText = getStreamedAgentText(state);
    let pendingAgentDeltaSource = getPendingAgentDeltaSource(state);

    const finalize = (envelopes: SessionEnvelope[]): CodexMapperResult => ({
        currentTurnId,
        startedSubagents,
        activeSubagents,
        providerSubagentToSessionSubagent,
        pendingAgentText,
        pendingAgentSubagent,
        streamedAgentText,
        pendingAgentDeltaSource,
        envelopes,
    });

    const flushPendingAgentText = (
        envelopes: SessionEnvelope[],
        options: { force?: boolean } = {},
    ) => {
        const { force = false } = options;
        if (!pendingAgentText) {
            return;
        }

        const shouldFlush = force
            || pendingAgentText.length >= AGENT_DELTA_FLUSH_THRESHOLD
            || pendingAgentText.includes('\n\n');
        if (!shouldFlush) {
            return;
        }

        const subagent = pendingAgentSubagent ?? undefined;
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', {
            t: 'text',
            text: pendingAgentText,
        }, opts));
        pendingAgentText = '';
        pendingAgentSubagent = null;
        streamedAgentText = true;
    };

    if (type === 'task_started') {
        if (currentTurnId) {
            return finalize([]);
        }

        const turnId = createId();
        const turnStart = createEnvelope('agent', { t: 'turn-start' }, { turn: turnId });
        currentTurnId = turnId;
        startedSubagents.clear();
        activeSubagents.clear();
        providerSubagentToSessionSubagent.clear();
        pendingAgentText = '';
        pendingAgentSubagent = null;
        streamedAgentText = false;
        pendingAgentDeltaSource = 'none';
        return finalize([turnStart]);
    }

    if (type === 'task_complete' || type === 'turn_aborted') {
        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });

        if (!currentTurnId) {
            pendingAgentText = '';
            pendingAgentSubagent = null;
            streamedAgentText = false;
            pendingAgentDeltaSource = 'none';
            return finalize(envelopes);
        }

        const lifecycleOpts = { turn: currentTurnId } satisfies CreateEnvelopeOptions;
        providerSubagentToSessionSubagent.clear();
        envelopes.push(...emitSubagentStops(lifecycleOpts, startedSubagents, activeSubagents));
        envelopes.push(createEnvelope('agent', {
            t: 'turn-end',
            status: pickTurnEndStatus(message, type),
        }, lifecycleOpts));
        currentTurnId = null;
        pendingAgentText = '';
        pendingAgentSubagent = null;
        streamedAgentText = false;
        pendingAgentDeltaSource = 'none';
        return finalize(envelopes);
    }

    if (type === 'token_count') {
        return finalize([]);
    }

    const subagent = resolveSessionSubagent(message, providerSubagentToSessionSubagent);

    if (type === 'item_started') {
        const item = message.item as { type?: unknown } | undefined;
        if (item?.type === 'AgentMessage') {
            const envelopes: SessionEnvelope[] = [];
            flushPendingAgentText(envelopes, { force: true });
            streamedAgentText = false;
            pendingAgentDeltaSource = 'none';
            return finalize(envelopes);
        }
        return finalize([]);
    }

    if (type === 'item_completed') {
        const item = message.item as { type?: unknown } | undefined;
        if (item?.type === 'AgentMessage') {
            const envelopes: SessionEnvelope[] = [];
            flushPendingAgentText(envelopes, { force: true });
            pendingAgentDeltaSource = 'none';
            return finalize(envelopes);
        }
        return finalize([]);
    }

    if (type === 'agent_message_content_delta') {
        if (pendingAgentDeltaSource === 'legacy') {
            return finalize([]);
        }

        const delta = typeof message.delta === 'string' ? message.delta : null;
        if (!delta) {
            return finalize([]);
        }

        const envelopes: SessionEnvelope[] = [];
        if (pendingAgentText.length > 0 && pendingAgentSubagent && subagent && pendingAgentSubagent !== subagent) {
            flushPendingAgentText(envelopes, { force: true });
        }
        if (!pendingAgentSubagent && subagent) {
            pendingAgentSubagent = subagent;
        }
        pendingAgentDeltaSource = 'content';
        pendingAgentText += delta;
        flushPendingAgentText(envelopes);
        return finalize(envelopes);
    }

    if (type === 'agent_message_delta') {
        // Some providers emit both content-delta and legacy delta with the same payload.
        // Once content deltas are observed for the current message, ignore legacy deltas
        // to avoid doubled text in mobile session updates.
        if (pendingAgentDeltaSource === 'content') {
            return finalize([]);
        }

        const delta = typeof message.delta === 'string' ? message.delta : null;
        if (!delta) {
            return finalize([]);
        }

        const envelopes: SessionEnvelope[] = [];
        if (pendingAgentText.length > 0 && pendingAgentSubagent && subagent && pendingAgentSubagent !== subagent) {
            flushPendingAgentText(envelopes, { force: true });
        }
        if (!pendingAgentSubagent && subagent) {
            pendingAgentSubagent = subagent;
        }
        pendingAgentDeltaSource = 'legacy';
        pendingAgentText += delta;
        flushPendingAgentText(envelopes);
        return finalize(envelopes);
    }

    if (type === 'agent_message') {
        if (typeof message.message !== 'string') {
            return finalize([]);
        }

        const envelopes: SessionEnvelope[] = [];

        if (streamedAgentText) {
            flushPendingAgentText(envelopes, { force: true });
            streamedAgentText = false;
            pendingAgentText = '';
            pendingAgentSubagent = null;
            pendingAgentDeltaSource = 'none';
            return finalize(envelopes);
        }

        pendingAgentText = '';
        pendingAgentSubagent = null;
        pendingAgentDeltaSource = 'none';
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'text', text: message.message }, opts));
        streamedAgentText = false;
        return finalize(envelopes);
    }

    if (type === 'agent_reasoning' || type === 'agent_reasoning_delta') {
        const text = typeof message.text === 'string'
            ? message.text
            : (typeof message.delta === 'string' ? message.delta : null);

        if (!text) {
            return finalize([]);
        }

        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'text', text, thinking: true }, opts));
        return finalize(envelopes);
    }

    if (type === 'exec_command_begin' || type === 'exec_approval_request') {
        const call = pickCallId(message);
        const { call_id: _callIdSnake, callId: _callIdCamel, type: _type, ...args } = message;

        const command = summarizeCommand((args as Record<string, unknown>).command);
        const description = typeof (args as Record<string, unknown>).description === 'string'
            ? ((args as Record<string, string>).description)
            : (command ?? 'Execute command');

        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(
            createEnvelope('agent', {
                t: 'tool-call-start',
                call,
                name: 'CodexBash',
                title: commandToTitle(command),
                description,
                args: args as Record<string, unknown>,
            }, opts)
        );
        return finalize(envelopes);
    }

    if (type === 'exec_command_end') {
        const call = pickCallId(message);
        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'tool-call-end', call }, opts));
        return finalize(envelopes);
    }

    if (type === 'patch_apply_begin') {
        const call = pickCallId(message);
        const autoApproved = (message as { auto_approved?: unknown }).auto_approved;
        const changes = (message as { changes?: unknown }).changes;

        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(
            createEnvelope('agent', {
                t: 'tool-call-start',
                call,
                name: 'CodexPatch',
                title: 'Apply patch',
                description: patchDescription(changes),
                args: {
                    auto_approved: autoApproved,
                    changes,
                },
            }, opts)
        );
        return finalize(envelopes);
    }

    if (type === 'patch_apply_end') {
        const call = pickCallId(message);
        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'tool-call-end', call }, opts));
        return finalize(envelopes);
    }

    if (type === 'mcp_tool_call_begin') {
        const invocation = asRecord(message.invocation);
        if (!invocation) {
            return finalize([]);
        }

        const server = typeof invocation.server === 'string' ? invocation.server : 'mcp';
        if (server === 'happy') {
            return finalize([]);
        }
        const tool = typeof invocation.tool === 'string' ? invocation.tool : 'unknown';
        const invocationArguments = asRecord(invocation.arguments) ?? {};
        const call = pickCallId(message);
        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', {
            t: 'tool-call-start',
            call,
            name: `MCP:${server}/${tool}`,
            title: `${server}.${tool}`,
            description: `Run MCP tool ${server}.${tool}`,
            args: {
                server,
                tool,
                ...invocationArguments,
            },
        }, opts));
        return finalize(envelopes);
    }

    if (type === 'mcp_tool_call_end') {
        const invocation = asRecord(message.invocation);
        const server = invocation && typeof invocation.server === 'string'
            ? invocation.server
            : null;
        if (server === 'happy') {
            return finalize([]);
        }

        const call = pickCallId(message);
        const envelopes: SessionEnvelope[] = [];
        flushPendingAgentText(envelopes, { force: true });
        currentTurnId = ensureTurn(currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(currentTurnId, subagent);
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'tool-call-end', call }, opts));
        return finalize(envelopes);
    }

    return finalize([]);
}

export function mapCodexProcessorMessageToSessionEnvelopes(
    message: ReasoningOutput | DiffToolCall | DiffToolResult,
    state: CodexTurnState,
): CodexProcessorMapperResult {
    const toolLikeMessage = message as LegacyToolLikeMessage;
    const envelopes: SessionEnvelope[] = [];

    if (message.type === 'reasoning') {
        const turnId = ensureTurn(state.currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(turnId);
        envelopes.push(createEnvelope('agent', {
            t: 'text',
            text: message.message,
            thinking: true,
        }, opts));
        return {
            currentTurnId: turnId,
            envelopes,
        };
    }

    if (message.type === 'tool-call') {
        const turnId = ensureTurn(state.currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(turnId);
        const title = typeof (toolLikeMessage.input as { title?: unknown } | undefined)?.title === 'string'
            ? (toolLikeMessage.input as { title: string }).title
            : `${toolLikeMessage.name || 'Tool'} call`;

        envelopes.push(createEnvelope('agent', {
            t: 'tool-call-start',
            call: toolLikeMessage.callId,
            name: toolLikeMessage.name || 'unknown',
            title,
            description: title,
            args: (toolLikeMessage.input && typeof toolLikeMessage.input === 'object'
                ? toolLikeMessage.input
                : {}) as Record<string, unknown>,
        }, opts));
        return {
            currentTurnId: turnId,
            envelopes,
        };
    }

    if (message.type === 'tool-call-result') {
        const turnId = ensureTurn(state.currentTurnId, envelopes);
        const opts = buildEnvelopeOptions(turnId);
        const content = toolLikeMessage.output?.content;
        if (typeof content === 'string' && content.trim().length > 0) {
            envelopes.push(createEnvelope('agent', {
                t: 'text',
                text: content,
                thinking: true,
            }, opts));
        }
        envelopes.push(createEnvelope('agent', {
            t: 'tool-call-end',
            call: toolLikeMessage.callId,
        }, opts));
        return {
            currentTurnId: turnId,
            envelopes,
        };
    }

    return {
        currentTurnId: state.currentTurnId,
        envelopes: [],
    };
}
