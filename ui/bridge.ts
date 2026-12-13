import type { PassboxBoardSnapshot } from '../src/types.js';
import { state, t } from './state.js';

interface HostContext {
  theme?: string;
  displayMode?: string;
  containerDimensions?: { maxHeight?: number };
  styles?: { variables?: Record<string, unknown> };
}
export interface ToolResult<T = PassboxBoardSnapshot> {
  isError?: boolean;
  structuredContent?: T;
  content?: Array<{ type: string; text: string }>;
}
let nextId = 1;
const pending = new Map<number, { resolve: (result: unknown) => void; reject: (reason: Error) => void; timer: number }>();
function request<T>(method: string, params: object): Promise<T> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('RPC timeout: ' + method)); }, 15000);
    pending.set(id, { resolve: result => resolve(result as T), reject, timer });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}
export function notify(method: string, params: object) {
  window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
}
export function callTool<T = PassboxBoardSnapshot>(name: string, args: object) {
  return request<ToolResult<T>>('tools/call', { name, arguments: args });
}

function applyContext(ctx: HostContext) {
  if (ctx.theme === 'dark' || ctx.theme === 'light') document.documentElement.setAttribute('data-theme', ctx.theme);
  for (const [key, value] of Object.entries(ctx.styles?.variables ?? {})) {
    if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value);
  }
  const max = ctx.containerDimensions?.maxHeight;
  const hasMax = typeof max === 'number';
  if (hasMax || ctx.displayMode === 'fullscreen' || state.displayMode === 'pending') {
    const inline = hasMax && ctx.displayMode !== 'fullscreen';
    state.displayMode = inline ? 'inline' : 'pane';
    state.inlineMaxHeight = inline ? Math.max(1, Math.min(800, Math.floor(max))) : 800;
    document.body.classList.toggle('mode-inline', inline);
    document.documentElement.style.setProperty('--inline-max', state.inlineMaxHeight + 'px');
  }
}

export async function connect(onPayload: (payload: ToolResult) => void, onContext: () => void, onFocus: (taskId: string) => void) {
  window.addEventListener('message', event => {
    if (event.source && event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    const waiter = pending.get(msg.id);
    if (waiter && ('result' in msg || 'error' in msg)) {
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message || 'RPC error'), { code: msg.error.code }));
      else waiter.resolve(msg.result);
    } else if (msg.method === 'ping' && msg.id !== undefined) {
      window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
    } else if (msg.method === 'ui/notifications/tool-input' && typeof msg.params?.arguments?.task_id === 'string') {
      onFocus(msg.params.arguments.task_id);
    } else if (msg.method === 'ui/notifications/tool-result') {
      onPayload(msg.params);
    } else if (msg.method === 'ui/notifications/host-context-changed') {
      applyContext(msg.params ?? {});
      onContext();
    }
  });
  for (const version of ['2026-01-26', '2025-11-25', '2025-06-18']) {
    try {
      const init = await request<{ hostContext?: HostContext }>('ui/initialize', {
        protocolVersion: version, appInfo: { name: 'Passbox Status Board', version: '__PASSBOX_VERSION__' },
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
      });
      applyContext(init.hostContext ?? {});
      state.connected = true;
      notify('ui/notifications/initialized', {});
      return true;
    } catch { /* Try the previous protocol version. */ }
  }
  return false;
}

let toastTimer: number;
export function showToast(message: string) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}
export async function openWorkspaceFileOrCopy(uri: string, line: string, raw: string) {
  if (!uri) return;
  for (const target of line && line !== uri ? [line, uri] : [uri]) {
    try {
      const result = await request<{ isError?: boolean; error?: { code?: number } }>('com.google.antigravity/toggle-aux-pane', {
        tabType: 'fileView', uri: target,
      });
      if (result?.error?.code === -32601) break;
      if (!result?.isError && !result?.error) return;
    } catch (error) {
      if ((error as { code?: number }).code === -32601) break;
    }
  }
  try { await navigator.clipboard.writeText(raw); showToast(t('copied') + raw); }
  catch { showToast(t('fileOpenFailed')); }
}
