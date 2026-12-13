import { DEFAULT_UI_PREFS, type PassboxBoardSnapshot } from '../src/types.js';
import { I18N } from './i18n.js';

export const state = {
  ...DEFAULT_UI_PREFS,
  board: null as PassboxBoardSnapshot | null,
  displayMode: 'pending' as 'pending' | 'pane' | 'inline',
  inlineMaxHeight: 800,
  initialFocusTaskId: null as string | null,
  inlineFocusedOnly: false,
  query: '',
  goal: '',
  offset: undefined as number | undefined,
  pageTrail: [] as number[],
  syncFailed: false,
  selectedTaskId: null as string | null,
  selectedRunByTask: new Map<string, string>(),
  selectedNode: '',
  streamFilter: 'all',
  followTail: true,
  envelopes: new Set<string>(),
  promptExpanded: new Set<string>(),
  disclosure: new Map<string, boolean>(),
  scroll: new Map<string, number>(),
  confirmCancelTask: null as string | null,
  cancelingTasks: new Set<string>(),
  pointerDown: false,
  lastUserScrollMs: 0,
  restoringScroll: false,
  connected: false,
};

export function t<K extends keyof typeof I18N.zh>(key: K): typeof I18N.zh[K] {
  return I18N[state.lang][key];
}
