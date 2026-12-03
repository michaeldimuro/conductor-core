import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import type { RunEvent, TranscriptEntry } from './api.js';
import { live } from './live.js';

/** Journaled transcript plus live `run.event`s, merged by sequence number. */
export function useTranscript(orgId: string, runId: string, isLive: boolean) {
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [error, setError] = useState<unknown>(undefined);
  const [loaded, setLoaded] = useState(false);
  const lastSeq = useRef(0);

  const merge = useCallback((incoming: TranscriptEntry[]) => {
    if (incoming.length === 0) return;
    lastSeq.current = Math.max(lastSeq.current, ...incoming.map((e) => e.seq));
    setEntries((prev) => {
      const bySeq = new Map(prev.map((e) => [e.seq, e]));
      for (const e of incoming) bySeq.set(e.seq, e);
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    });
  }, []);
  const catchUp = useCallback(() => {
    api.runTranscript(orgId, runId, lastSeq.current ? { afterSeq: lastSeq.current } : undefined).then(
      (rows) => {
        merge(rows);
        setError(undefined);
        setLoaded(true);
      },
      (e: unknown) => {
        setError(e);
        setLoaded(true);
      },
    );
  }, [orgId, runId, merge]);

  useEffect(() => {
    setEntries([]);
    setLoaded(false);
    lastSeq.current = 0;
    catchUp();
  }, [catchUp]);

  useEffect(() => {
    if (!isLive) return;
    const unwatch = live.watchRun(runId);
    const off = live.on((msg) => {
      if (msg.name === 'run.event' && msg.payload.runId === runId) {
        // A gap means events were missed (reconnect, slow start): fetch the journal from the last one seen.
        if (msg.payload.seq > lastSeq.current + 1) catchUp();
        merge([{ seq: msg.payload.seq, ts: Date.now(), event: msg.payload.event as RunEvent }]);
      } else if (msg.name === 'run.finished' && msg.payload.runId === runId) catchUp();
    });
    const offReconnect = live.onReconnect(catchUp);
    return () => {
      unwatch();
      off();
      offReconnect();
    };
  }, [runId, isLive, merge, catchUp]);

  return { entries, error, loaded, reload: catchUp };
}

export type Row =
  | { kind: 'event'; seq: number; ts: number; event: Exclude<RunEvent, { type: 'tool_call' | 'tool_result' }> }
  | { kind: 'tool'; seq: number; ts: number; name: string; input: unknown; result?: { output: string; isError: boolean } };

/** Pair each tool call with its result so one collapsible row shows both. */
export function toRows(entries: TranscriptEntry[]): Row[] {
  const rows: Row[] = [];
  const calls = new Map<string, Extract<Row, { kind: 'tool' }>>();
  for (const { seq, ts, event } of entries) {
    if (event.type === 'tool_call') {
      const row: Row = { kind: 'tool', seq, ts, name: event.name, input: event.input };
      calls.set(event.id, row);
      rows.push(row);
    } else if (event.type === 'tool_result') {
      const call = calls.get(event.id);
      if (call) call.result = { output: event.output, isError: event.isError };
      else rows.push({ kind: 'tool', seq, ts, name: event.name, input: undefined, result: { output: event.output, isError: event.isError } });
    } else rows.push({ kind: 'event', seq, ts, event });
  }
  return rows;
}

