import type { Accessor } from "solid-js";
import { createEffect, createSignal, untrack } from "solid-js";
import { preferences } from "../theme/preferences.ts";

type QueryKeyPart = string | number | boolean | null | undefined;
export type QueryKey = readonly QueryKeyPart[];

interface EntrySubscriber {
  invalidate: () => void;
  sync: () => void;
}

interface CacheEntry {
  key: QueryKey;
  serialized: string;
  data: unknown;
  hasData: boolean;
  error: unknown;
  isLoading: boolean;
  isFetching: boolean;
  controller: AbortController | null;
  inFlight: Promise<unknown> | null;
  subscribers: Set<EntrySubscriber>;
}

export interface CreateQueryOptions<T> {
  key: Accessor<QueryKey> | QueryKey;
  fetcher: (signal: AbortSignal) => Promise<T>;
  enabled?: Accessor<boolean> | boolean;
  initialData?: T;
  autoRefresh?: Accessor<boolean> | boolean;
}

export interface QueryResult<T> {
  data: Accessor<T | undefined>;
  error: Accessor<unknown>;
  isLoading: Accessor<boolean>;
  isFetching: Accessor<boolean>;
  refetch: () => Promise<T | undefined>;
  setData: (next: T | ((prev: T | undefined) => T)) => void;
}

const maxInactiveCacheEntries = 48;
const queryCache = new Map<string, CacheEntry>();

function keyStartsWith(key: QueryKey, prefix: QueryKey): boolean {
  if (prefix.length > key.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    if (key.at(index) !== prefix.at(index)) {
      return false;
    }
  }
  return true;
}

function touchEntry(entry: CacheEntry): void {
  queryCache.delete(entry.serialized);
  queryCache.set(entry.serialized, entry);
}

function evictInactiveEntries(): void {
  if (queryCache.size <= maxInactiveCacheEntries) {
    return;
  }
  let inactiveCount = 0;
  for (const entry of queryCache.values()) {
    if (entry.subscribers.size === 0 && entry.inFlight === null) {
      inactiveCount += 1;
    }
  }
  for (const [key, entry] of queryCache) {
    if (queryCache.size <= maxInactiveCacheEntries || inactiveCount <= 0) {
      break;
    }
    if (entry.subscribers.size === 0 && entry.inFlight === null) {
      queryCache.delete(key);
      inactiveCount -= 1;
    }
  }
}

function notifySync(entry: CacheEntry): void {
  for (const subscriber of entry.subscribers) {
    subscriber.sync();
  }
}

function getOrCreateEntry(key: QueryKey, initialData?: unknown): CacheEntry {
  const serialized = JSON.stringify(key);
  let entry = queryCache.get(serialized);
  if (!entry) {
    entry = {
      key,
      serialized,
      data: initialData,
      hasData: initialData !== undefined,
      error: undefined,
      isLoading: false,
      isFetching: false,
      controller: null,
      inFlight: null,
      subscribers: new Set(),
    };
    queryCache.set(serialized, entry);
    evictInactiveEntries();
  } else {
    touchEntry(entry);
  }
  return entry;
}

function resolveAccessor<T>(input: Accessor<T> | T): T {
  return typeof input === "function" ? (input as Accessor<T>)() : input;
}

export function invalidateQueries(prefix?: QueryKey): void {
  for (const entry of queryCache.values()) {
    if (!prefix || keyStartsWith(entry.key, prefix)) {
      for (const subscriber of entry.subscribers) {
        subscriber.invalidate();
      }
    }
  }
}

export function clearQueryCache(): void {
  for (const entry of queryCache.values()) {
    entry.controller?.abort();
  }
  queryCache.clear();
}

export function createQuery<T>(options: CreateQueryOptions<T>): QueryResult<T> {
  const initial = options.initialData;
  const [dataBox, setDataBox] = createSignal<{ value: T | undefined }>({ value: initial });
  const data = (): T | undefined => dataBox().value;
  const [error, setError] = createSignal<unknown>(undefined);
  const [isLoading, setIsLoading] = createSignal(false);
  const [isFetching, setIsFetching] = createSignal(false);

  function syncFromEntry(entry: CacheEntry): void {
    setDataBox({ value: entry.hasData ? (entry.data as T) : initial });
    setError(entry.error);
    setIsLoading(entry.isLoading);
    setIsFetching(entry.isFetching);
  }

  async function executeFetch(entry: CacheEntry, force = false): Promise<T | undefined> {
    if (!force && entry.inFlight) {
      return (await entry.inFlight) as T | undefined;
    }

    entry.controller?.abort();
    const controller = new AbortController();
    entry.controller = controller;

    entry.error = undefined;
    if (!entry.hasData) {
      entry.isLoading = true;
    }
    entry.isFetching = true;
    notifySync(entry);

    const requestPromise = untrack(async () => options.fetcher(controller.signal));
    entry.inFlight = requestPromise;

    try {
      const result = await requestPromise;
      if (entry.controller !== controller) {
        return undefined;
      }
      entry.data = result;
      entry.hasData = true;
      entry.error = undefined;
      touchEntry(entry);
      return result;
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === "AbortError") ||
        entry.controller !== controller
      ) {
        return undefined;
      }
      entry.error = err;
      return undefined;
    } finally {
      if (entry.inFlight === requestPromise) {
        entry.inFlight = null;
      }
      if (entry.controller === controller) {
        entry.controller = null;
        entry.isLoading = false;
        entry.isFetching = false;
        notifySync(entry);
        evictInactiveEntries();
      }
    }
  }

  createEffect(
    () => {
      const enabled = options.enabled === undefined ? true : resolveAccessor(options.enabled);
      const key = resolveAccessor(options.key);
      return { enabled, key, serialized: JSON.stringify(key) };
    },
    (state) => {
      const entry = getOrCreateEntry(state.key, initial);
      syncFromEntry(entry);

      if (!state.enabled) {
        setIsLoading(false);
        setIsFetching(false);
        return;
      }

      const subscriber: EntrySubscriber = {
        invalidate: () => {
          void executeFetch(entry, true);
        },
        sync: () => {
          syncFromEntry(entry);
        },
      };
      entry.subscribers.add(subscriber);
      // Reuse in-flight cold-load requests across subscribers and avoid starving slow requests
      if (!entry.inFlight) {
        void executeFetch(entry, entry.hasData);
      }

      return () => {
        entry.subscribers.delete(subscriber);
        if (entry.subscribers.size === 0 && entry.controller) {
          entry.controller.abort();
        }
        evictInactiveEntries();
      };
    },
  );

  createEffect(
    () => {
      const enabled = options.enabled === undefined ? true : resolveAccessor(options.enabled);
      const shouldPoll =
        options.autoRefresh === undefined ? false : resolveAccessor(options.autoRefresh);
      const prefs = preferences();
      return {
        active: enabled && shouldPoll && prefs.autoRefreshEnabled,
        intervalMs: prefs.autoRefreshSec * 1000,
      };
    },
    (state) => {
      if (!state.active || typeof window === "undefined") {
        return;
      }
      const timerId = window.setInterval(() => {
        if (document.visibilityState !== "visible") {
          return;
        }
        const key = untrack(() => resolveAccessor(options.key));
        const entry = getOrCreateEntry(key, initial);
        // Skip the tick while a previous request is still running so slow endpoints can settle
        if (entry.inFlight) {
          return;
        }
        void executeFetch(entry, true);
      }, state.intervalMs);

      return () => {
        window.clearInterval(timerId);
      };
    },
  );

  async function refetch(): Promise<T | undefined> {
    const key = untrack(() => resolveAccessor(options.key));
    const entry = getOrCreateEntry(key, initial);
    return executeFetch(entry, true);
  }

  function setData(next: T | ((prev: T | undefined) => T)): void {
    const key = untrack(() => resolveAccessor(options.key));
    const entry = getOrCreateEntry(key, initial);
    const computed =
      typeof next === "function" ? (next as (prev: T | undefined) => T)(untrack(data)) : next;
    entry.data = computed;
    entry.hasData = true;
    notifySync(entry);
  }

  return {
    data,
    error,
    isLoading,
    isFetching,
    refetch,
    setData,
  };
}
