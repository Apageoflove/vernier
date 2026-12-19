import type { ChatEngine } from './types.ts';
import { createPairingCore, PAIRING_TOKEN_LENGTH, type PairingCore } from './bot/pairing.ts';

/**
 * F4: a fourth, optional argument. Pass the same `PairingCore` the IM gateway uses, and one pairing code
 * issued from the Workbench serves both surfaces — an operator pairs a phone in the Web UI and an IM chat
 * with the same five-minute code. Absent means a private core, which is exactly what this was before F4.
 */
export function remoteDevices(engine: ChatEngine, now = Date.now, canAccessConversation: (id: string) => boolean = () => true, pairing?: PairingCore) {
  // F4: the code, the expiry, the constant-time compare, the lockout and the token lifetime are the shared
  // core in bot/pairing.ts. What stays here is this surface's own job: the role checks, the conversation
  // access check and the action routing.
  const core = pairing ?? createPairingCore({ now });
  const audit: { device: string; action: string; at: number }[] = [];
  function denied(): never { throw Object.assign(new Error('设备未获授权或配对已失效'), { status: 403 }); }
  return {
    status() { return { devices: core.snapshot().devices, audit: audit.slice(-30) }; },
    start() { return core.start(); },
    claim(id: unknown, code: unknown, name: unknown) { return core.claim(id, code, name); },
    change(id: unknown, role: unknown) { return core.change(id, role); },
    async access(auth: string, action: string, body: Record<string, unknown>) {
      const token = /^Device ([A-Za-z0-9_-]+)$/.exec(auth)?.[1];
      const device = token && token.length === PAIRING_TOKEN_LENGTH ? core.deviceFor(token) : undefined;
      if (!device) return denied();
      device.lastSeen = now(); audit.push({ device: device.id, action, at: now() }); if (audit.length > 200) audit.shift();
      if (action === 'list') return { role: device.role, conversations: engine.listConversations().filter(({ id }) => canAccessConversation(id)).map(({ id, title }) => ({ id, title })) };
      const id = String(body.id);
      if (!canAccessConversation(id)) return denied();
      if (action === 'read') {
        const { turns } = engine.getConversation(id);
        return { turns: turns.slice(-30).map(t => ({ user: t.userText, status: t.status, approvals: t.blocks.flatMap(b => b.kind === 'approval' && b.decision === 'pending' ? [{id:b.approvalId, tool:b.toolName, summary:b.summary}] : []), text: t.blocks.filter(b => b.kind === 'text').map(b => b.text).join('\n') })) };
      }
      if (device.role !== 'operator') return denied();
      if (action === 'send' && typeof body.text === 'string' && body.text.trim() && body.text.length <= 32000) return engine.send(id, { text: body.text });
      if (action === 'approval') {
        const decision = body.decision;
        if (decision !== 'allow' && decision !== 'deny') return denied();
        const found = engine.getConversation(id).turns.some(t => t.status === 'running' && t.blocks.some(b => b.kind === 'approval' && b.decision === 'pending' && b.approvalId === body.approvalId));
        if (!found) return denied();
        engine.resolveApproval(String(body.approvalId), decision); return { ok:true };
      }
      if (action === 'abort') { await engine.abort(id); return { ok: true }; }
      return denied();
    },
  };
}
