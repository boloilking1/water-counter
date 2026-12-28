import { supabase } from './supabase';
import type { Bottle, Sip } from './calculations';

export type SyncOp =
  | { type: 'insert_sip'; sip: Sip }
  | { type: 'delete_sip'; id: string }
  | { type: 'upsert_bottle'; bottle: Bottle }
  | { type: 'close_bottle'; id: string; finished_at: string }
  | {
      type: 'upsert_settings';
      userId: string;
      daily_goal_liters: number;
      discarded_bottle_ids: string[];
    }
  | { type: 'reset_all'; userId: string };

export interface UserSettings {
  daily_goal_liters: number;
  discarded_bottle_ids: string[];
}

export interface LocalCache {
  bottles: Bottle[];
  sips: Sip[];
}

export interface RemoteData extends LocalCache {
  settings: UserSettings | null;
}

export interface FlushResult {
  synced: number;
  remaining: number;
  error: string | null;
}

const DEFAULT_DAILY_GOAL_LITERS = 2.0;
const REMOTE_SIPS_DAYS = 90;
const PAGE_SIZE = 1000;
const MAX_PAGES = 10;

const cacheKey = (userId: string) => `sorsi_cache_${userId}`;
const queueKey = (userId: string) => `sorsi_queue_${userId}`;
const goalKey = (userId: string) => `sorsi_goal_${userId}`;
const discardedKey = (userId: string) => `sorsi_discarded_${userId}`;

const activeFlushes = new Map<string, Promise<FlushResult>>();

export function createLocalId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback UUID v4-like per contesti non sicuri
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function safeReadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Quota localStorage piena o modalità privata restrittiva
  }
}

export function loadCache(userId: string): LocalCache {
  const data = safeReadJson<Partial<LocalCache>>(cacheKey(userId), {});
  return {
    bottles: Array.isArray(data.bottles) ? data.bottles : [],
    sips: Array.isArray(data.sips) ? data.sips : [],
  };
}

export function saveCache(userId: string, cache: LocalCache): void {
  safeWriteJson(cacheKey(userId), cache);
}

export function loadQueue(userId: string): SyncOp[] {
  const data = safeReadJson<unknown>(queueKey(userId), []);
  return Array.isArray(data) ? (data as SyncOp[]) : [];
}

export function saveQueue(userId: string, queue: SyncOp[]): void {
  safeWriteJson(queueKey(userId), queue);
}

export function enqueueOp(userId: string, op: SyncOp): SyncOp[] {
  const current = loadQueue(userId);
  const next = [...current, op];
  saveQueue(userId, next);
  return next;
}

export function loadDailyGoal(userId: string): number {
  try {
    const raw = localStorage.getItem(goalKey(userId));
    if (!raw) return DEFAULT_DAILY_GOAL_LITERS;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 5.0) {
      return parsed;
    }
    return DEFAULT_DAILY_GOAL_LITERS;
  } catch {
    return DEFAULT_DAILY_GOAL_LITERS;
  }
}

export function saveDailyGoal(userId: string, liters: number): void {
  try {
    const clamped = Math.min(5.0, Math.max(0.5, Number(liters.toFixed(2))));
    localStorage.setItem(goalKey(userId), String(clamped));
  } catch {
    // Ignora errori storage
  }
}

export function loadDiscardedIds(userId: string): Set<string> {
  const arr = safeReadJson<unknown>(discardedKey(userId), []);
  if (!Array.isArray(arr)) return new Set();
  return new Set(arr.filter((item): item is string => typeof item === 'string'));
}

export function saveDiscardedIds(userId: string, ids: Set<string>): void {
  safeWriteJson(discardedKey(userId), Array.from(ids));
}

function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code: unknown }).code) : '';
  return code === '42P01' || code === 'PGRST205';
}

async function executeSyncOp(op: SyncOp): Promise<void> {
  switch (op.type) {
    case 'insert_sip': {
      const { error } = await supabase
        .from('sips')
        .upsert(op.sip, { onConflict: 'id' });
      if (error) throw error;
      return;
    }
    case 'delete_sip': {
      const { error } = await supabase.from('sips').delete().eq('id', op.id);
      if (error) throw error;
      return;
    }
    case 'upsert_bottle': {
      const { error } = await supabase
        .from('bottles')
        .upsert(op.bottle, { onConflict: 'id' });
      if (error) throw error;
      return;
    }
    case 'close_bottle': {
      const { error } = await supabase
        .from('bottles')
        .update({ is_active: false, finished_at: op.finished_at })
        .eq('id', op.id);
      if (error) throw error;
      return;
    }
    case 'upsert_settings': {
      const { error } = await supabase.from('user_settings').upsert(
        {
          user_id: op.userId,
          daily_goal_liters: op.daily_goal_liters,
          discarded_bottle_ids: op.discarded_bottle_ids,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );
      if (error && !isMissingTableError(error)) throw error;
      return;
    }
    case 'reset_all': {
      const { error: sipError } = await supabase
        .from('sips')
        .delete()
        .eq('user_id', op.userId);
      if (sipError) throw sipError;
      const { error: bottleError } = await supabase
        .from('bottles')
        .delete()
        .eq('user_id', op.userId);
      if (bottleError) throw bottleError;
      try {
        await supabase
          .from('user_settings')
          .update({
            discarded_bottle_ids: [],
            updated_at: new Date().toISOString(),
          })
          .eq('user_id', op.userId);
      } catch {
        // Ignora se la tabella user_settings non esiste ancora
      }
      return;
    }
  }
}

async function runFlush(userId: string): Promise<FlushResult> {
  let synced = 0;

  while (true) {
    const queue = loadQueue(userId);
    if (queue.length === 0) {
      return { synced, remaining: 0, error: null };
    }

    const op = queue[0];
    try {
      await executeSyncOp(op);
      // Rilegge la coda attuale per non perdere operazioni aggiunte durante la richiesta
      const latest = loadQueue(userId);
      const next = latest.slice(1);
      saveQueue(userId, next);
      synced += 1;
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err !== null && 'message' in err
            ? String((err as { message: unknown }).message)
            : 'Errore di sincronizzazione';
      return {
        synced,
        remaining: loadQueue(userId).length,
        error: message,
      };
    }
  }
}

export function flushSyncQueue(userId: string): Promise<FlushResult> {
  const existing = activeFlushes.get(userId);
  if (existing) return existing;

  const promise = runFlush(userId).finally(() => {
    activeFlushes.delete(userId);
  });
  activeFlushes.set(userId, promise);
  return promise;
}

/**
 * Scarica bottiglie e sorsi (ultimi 90 giorni con paginazione a blocchi da 1000)
 * evitando il troncamento silenzioso delle 1000 righe di Supabase.
 */
export async function fetchRemoteData(userId: string): Promise<RemoteData> {
  const { data: bottles, error: bError } = await supabase
    .from('bottles')
    .select('*')
    .eq('user_id', userId)
    .order('started_at', { ascending: false })
    .limit(200);

  if (bError) throw bError;

  const cutoffIso = new Date(
    Date.now() - REMOTE_SIPS_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  const allSips: Sip[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const { data: chunk, error: sError } = await supabase
      .from('sips')
      .select('*')
      .eq('user_id', userId)
      .gte('created_at', cutoffIso)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (sError) throw sError;

    const rows = (chunk as Sip[] | null) ?? [];
    allSips.push(...rows);

    if (rows.length < PAGE_SIZE) break;
  }

  let settings: UserSettings | null = null;
  try {
    const { data: row, error: settingsError } = await supabase
      .from('user_settings')
      .select('daily_goal_liters, discarded_bottle_ids')
      .eq('user_id', userId)
      .maybeSingle();

    if (!settingsError && row) {
      const rawGoal = Number(row.daily_goal_liters);
      const goal =
        Number.isFinite(rawGoal) && rawGoal >= 0.5 && rawGoal <= 5.0
          ? Number(rawGoal.toFixed(2))
          : DEFAULT_DAILY_GOAL_LITERS;
      const discarded = Array.isArray(row.discarded_bottle_ids)
        ? row.discarded_bottle_ids.filter((id: unknown): id is string => typeof id === 'string')
        : [];
      settings = {
        daily_goal_liters: goal,
        discarded_bottle_ids: discarded,
      };
    }
  } catch {
    // Tabella user_settings opzionale finché non viene eseguita la query SQL
    settings = null;
  }

  return {
    bottles: (bottles as Bottle[] | null) ?? [],
    sips: allSips,
    settings,
  };
}
