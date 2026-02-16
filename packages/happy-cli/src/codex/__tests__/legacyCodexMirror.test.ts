import { describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@slopus/happy-wire';
import { mirrorSessionEnvelopeForLegacyCodexClients } from '../runCodex';

describe('mirrorSessionEnvelopeForLegacyCodexClients', () => {
    it('mirrors plain text as legacy codex message', () => {
        const session = { sendCodexMessage: vi.fn() };
        const envelope = createEnvelope('agent', { t: 'text', text: 'hello' });

        mirrorSessionEnvelopeForLegacyCodexClients(session, envelope);

        expect(session.sendCodexMessage).toHaveBeenCalledTimes(1);
        expect(session.sendCodexMessage).toHaveBeenCalledWith({
            type: 'message',
            message: 'hello',
        });
    });

    it('mirrors thinking text as legacy codex reasoning', () => {
        const session = { sendCodexMessage: vi.fn() };
        const envelope = createEnvelope('agent', { t: 'text', text: 'thinking...', thinking: true });

        mirrorSessionEnvelopeForLegacyCodexClients(session, envelope);

        expect(session.sendCodexMessage).toHaveBeenCalledTimes(1);
        expect(session.sendCodexMessage).toHaveBeenCalledWith({
            type: 'reasoning',
            message: 'thinking...',
        });
    });

    it('mirrors tool-call-start with a structured tool-call message', () => {
        const session = { sendCodexMessage: vi.fn() };
        const envelope = createEnvelope('agent', {
            t: 'tool-call-start',
            call: 'call-1',
            name: 'CodexPatch',
            title: 'Apply patch',
            description: 'Applying patch to files',
            args: {
                cwd: '/repo',
                changes: {
                    'a.ts': {},
                    'b.ts': {},
                },
            },
        });

        mirrorSessionEnvelopeForLegacyCodexClients(session, envelope);

        expect(session.sendCodexMessage).toHaveBeenCalledTimes(1);
        expect(session.sendCodexMessage).toHaveBeenCalledWith({
            type: 'tool-call',
            id: envelope.id,
            callId: 'call-1',
            name: 'CodexPatch',
            input: {
                cwd: '/repo',
                changes: {
                    'a.ts': {},
                    'b.ts': {},
                },
                _title: 'Apply patch',
                _description: 'Applying patch to files',
            },
        });
    });

    it('mirrors tool-call-end as legacy codex tool-call-result', () => {
        const session = { sendCodexMessage: vi.fn() };
        const envelope = createEnvelope('agent', { t: 'tool-call-end', call: 'call-2' });

        mirrorSessionEnvelopeForLegacyCodexClients(session, envelope);

        expect(session.sendCodexMessage).toHaveBeenCalledTimes(1);
        expect(session.sendCodexMessage).toHaveBeenCalledWith({
            type: 'tool-call-result',
            id: envelope.id,
            callId: 'call-2',
            output: { status: 'completed' },
        });
    });

    it('ignores non-agent envelopes', () => {
        const session = { sendCodexMessage: vi.fn() };
        const envelope = createEnvelope('user', { t: 'text', text: 'user message' });

        mirrorSessionEnvelopeForLegacyCodexClients(session, envelope);

        expect(session.sendCodexMessage).not.toHaveBeenCalled();
    });
});
