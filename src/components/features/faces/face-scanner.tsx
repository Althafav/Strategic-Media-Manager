"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Pause, Play, ScanFace } from "lucide-react";
import { faceScanQueueAction, nextUnscannedAction, saveFacesAction } from "@/app/faces/actions";
import { packEmbedding, type ScanResult } from "@/lib/face-types";
import { SCAN_EVENT } from "@/lib/face-scan-event";
import { BusyError, fetchRetry } from "@/lib/fetch-retry";
import { decode } from "@/lib/image-compress";
import type { MediaItem } from "@/lib/onedrive/types";

/** With nothing left to scan, how often to look for new photos (the nightly sync, other people's "Sync now"). */
const IDLE_MS = 5 * 60_000;
/** After OneDrive throttles the previews. */
const BUSY_MS = 2 * 60_000;
/** Save after this many photos, or this many faces (server actions take 1 MB). */
const SAVE_EVERY = 6;
const SAVE_FACES = 100;
const n = (v: number) => v.toLocaleString("en-GB");

/** One photo's 1920 px preview (the original is never fetched), or its result when it can't be read. */
async function load(item: MediaItem, signal: AbortSignal): Promise<Blob | null> {
  if (!item.preview) return null;
  try {
    return await fetchRetry(
      () => item.preview!,
      (res) => (res.ok ? res.blob() : Promise.reject(new Error(`preview ${res.status}`))),
      signal,
    );
  } catch (e) {
    // Throttled or stopped: end the run and try again later. Anything else: this photo can't be read.
    if (e instanceof BusyError || signal.aborted) throw e;
    return null;
  }
}

async function scan(item: MediaItem, blob: Blob | null, signal: AbortSignal): Promise<ScanResult> {
  const bitmap = blob && await decode(blob).catch(() => null);
  if (!bitmap) return { id: item.id, faces: [], failed: true };
  try {
    signal.throwIfAborted();
    const { detectFaces } = await import("@/lib/faces");
    const faces = await detectFaces(bitmap, { tiles: true });
    return { id: item.id, faces: faces.map((f) => ({ embedding: packEmbedding(f.embedding), box: f.box })) };
  } finally {
    bitmap.close();
  }
}

type Progress = { title: string; left: number; msPerPhoto?: number };

/** "about 2 h left", "about 12 min left", "under a minute left". */
function timeLeft(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return "under a minute left";
  if (mins < 90) return `about ${mins} min left`;
  return `about ${Math.round(mins / 60)} h left`;
}

/**
 * The admin starts indexing explicitly in this tab. Keep this choice in memory so reloading after a
 * browser process crash always opens the library with the scanner off.
 */
export function FaceScanner() {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [note, setNote] = useState<string>();
  const [paused, setPaused] = useState(true);
  const wake = useRef<() => void>(() => {});

  useEffect(() => {
    if (paused) return;
    const ctl = new AbortController();
    const { signal } = ctl;

    // Pace of this run (photos saved, time spent on them, downloads included), for the time-left estimate.
    let done = 0;
    let spent = 0;
    const pace = () => (done >= 6 ? spent / done : undefined);

    /** Scans everything waiting, event by event. Returns when nothing is left (or the run was stopped). */
    const drain = async () => {
      while (!signal.aborted) {
        const queue = (await faceScanQueueAction()).events ?? [];
        if (signal.aborted || !queue.length) return;
        // The first event that hands out photos. (Counts can run ahead of the index for a moment.)
        let event = queue[0];
        let items: MediaItem[] = [];
        for (const e of queue) {
          const next = await nextUnscannedAction(e.slug);
          if (next.error) throw new Error(next.error);
          if (next.items?.length) {
            event = e;
            items = next.items;
            break;
          }
        }
        if (signal.aborted || !items.length) return;
        let left = queue.reduce((t, e) => t + e.left, 0);
        setNote(undefined);
        setProgress({ title: event.title, left, msPerPhoto: pace() });
        if (typeof createImageBitmap !== "function" || typeof ImageBitmap === "undefined") {
          throw new Error("This browser cannot decode scan previews. Try a different browser.");
        }
        const { loadFaces } = await import("@/lib/faces");
        await loadFaces({ gpu: true });
        let batchStart = performance.now();

        let pending: ScanResult[] = [];
        const flush = async () => {
          if (!pending.length) return;
          const batch = pending;
          pending = [];
          const res = await saveFacesAction(event.slug, batch);
          if (res.error) throw new Error(res.error);
          left = Math.max(0, left - batch.length);
          done += batch.length;
          spent += performance.now() - batchStart;
          batchStart = performance.now();
          if (!signal.aborted) setProgress({ title: event.title, left, msPerPhoto: pace() });
        };

        let preview = await load(items[0], signal);
        for (const [index, item] of items.entries()) {
          if (signal.aborted) break;
          // Download one compressed preview ahead. Only the current photo is decoded.
          const next = items[index + 1];
          const [result, download] = await Promise.allSettled([
            scan(item, preview, signal),
            next ? load(next, signal) : Promise.resolve(null),
          ]);
          if (result.status === "rejected") throw result.reason;
          pending.push(result.value);
          if (download.status === "rejected") {
            await flush();
            throw download.reason;
          }
          preview = download.value;
          if (pending.length >= SAVE_EVERY || pending.reduce((t, r) => t + r.faces.length, 0) >= SAVE_FACES) await flush();
        }
        await flush();
      }
    };

    const loop = async () => {
      while (!signal.aborted) {
        let wait = IDLE_MS;
        try {
          await drain();
          if (signal.aborted) break;
          setNote(undefined);
        } catch (e) {
          if (signal.aborted) break;
          if (!(e instanceof BusyError)) throw e;
          wait = BUSY_MS;
          setNote("OneDrive is busy. Face scan continues in 2 minutes.");
        }
        setProgress(null);
        // Sleep until the next check, or until something asks for a scan.
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, wait);
          wake.current = done;
          signal.addEventListener("abort", done, { once: true });
        });
      }
    };

    // One tab scans at a time; the others wait their turn (and take over if that tab closes).
    const run = navigator.locks ? navigator.locks.request("smm-face-scan", { signal }, loop) : loop();
    void run.catch((error: unknown) => {
      if (signal.aborted) return;
      setNote(error instanceof Error ? error.message : "Face scan stopped.");
      setPaused(true);
    });

    const onRequest = () => wake.current();
    addEventListener(SCAN_EVENT, onRequest);
    return () => {
      removeEventListener(SCAN_EVENT, onRequest);
      ctl.abort();
      setProgress(null);
    };
  }, [paused]);

  const toggle = () => {
    setNote(undefined);
    setPaused(!paused);
  };

  return (
    <div role="status" className="flex items-center gap-2 shrink-0 text-xs text-subtle">
      {progress ? <Loader2 className="size-3.5 animate-spin" /> : <ScanFace className="size-3.5" />}
      <span className="hidden lg:inline max-w-80 truncate" title={progress ? `Scanning ${progress.title}` : undefined}>
        {paused
          ? note ?? "Face scan off"
          : progress
            ? `Scanning faces: ${n(progress.left)} photos to go, ${progress.msPerPhoto ? timeLeft(progress.left * progress.msPerPhoto) : "working out the time"}`
            : note ?? "Face scan on"}
      </span>
      <button
        type="button"
        onClick={toggle}
        aria-label={paused ? "Start face scan" : "Pause face scan"}
        title={note ?? (paused ? "Start face scan" : "Pause face scan")}
        className="size-7 grid place-items-center rounded-md hover:bg-muted text-foreground"
      >
        {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
      </button>
    </div>
  );
}
