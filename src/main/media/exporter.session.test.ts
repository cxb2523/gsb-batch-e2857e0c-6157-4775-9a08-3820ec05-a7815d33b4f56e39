/**
 * Per-session export job isolation and lifecycle (#137 Slice 3 + export
 * cancellation/temp-resource lifecycle).
 *
 * FFmpeg spawns are mocked — no encoder runs here; each fake process's
 * `close` is driven by the test. What this pins:
 *  - two sessions export concurrently (one process per export, parallel —
 *    not serialized),
 *  - `cancel(owner)` kills only that owner's process and flips only that
 *    owner's cancelled flag: the other session's export still completes,
 *  - a cancellation reports the dedicated `export:cancelled` event, never an
 *    `export:complete`, and the export promise rejects (IPC answers failure),
 *  - both the filter-script temp directory and the baked-title directory are
 *    removed however a run settles: completion, failure, or cancellation —
 *    including a cancel that lands while the filter script is still being
 *    written, before any process exists,
 *  - two exports on the same owner never share or delete each other's temp
 *    directories: cancelling the old job cannot reach the new job's state,
 *  - `export:cancel` resolves the session from its own sender and touches
 *    nothing when the sender belongs to no session.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'path';
import os from 'os';
import { promises as fsp } from 'fs';
import { createEmptyProject } from '../../shared/types/project';
import type { Clip, Project } from '../../shared/types/project';
import { Exporter, ExportCancelledError, registerExportHandlers } from './exporter';

const { spawned, ipcHandlers, fromWebContents, spawn } = vi.hoisted(() => {
  const spawned: any[] = [];
  const ipcHandlers = new Map<string, (...args: any[]) => any>();
  const fromWebContents = vi.fn();
  // Stand-in ChildProcess: registration only — close is emitted by tests.
  const spawn = () => {
    const handlers = new Map<string, Array<(...args: any[]) => void>>();
    const proc: any = {
      killed: 0,
      kill: () => {
        proc.killed += 1;
      },
      stderr: { on: () => proc.stderr },
      on: (event: string, cb: (...args: any[]) => void) => {
        const list = handlers.get(event) ?? [];
        list.push(cb);
        handlers.set(event, list);
      },
      emit: (event: string, ...args: any[]) => {
        for (const cb of handlers.get(event) ?? []) cb(...args);
      },
    };
    spawned.push(proc);
    return proc;
  };
  return { spawned, ipcHandlers, fromWebContents, spawn };
});

vi.mock('child_process', () => ({ spawn }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: any[]) => any) => {
      ipcHandlers.set(channel, listener);
    },
  },
  BrowserWindow: { fromWebContents },
  shell: { showItemInFolder: () => {} },
  dialog: { showSaveDialog: async () => ({ canceled: true }) },
  app: undefined,
  default: {},
}));

const TMP = path.join(os.tmpdir(), `palmier-exporter-session-${process.pid}`);
const SOURCE = path.join(TMP, 'src.mp4');

/** One eligible video clip on a real (pre-written) source file. */
function projectWithClip(): Project {
  const project = createEmptyProject();
  project.media = [{
    id: 'm1',
    path: SOURCE,
    filename: 'src.mp4',
    type: 'video',
    duration: 300,
    fps: 30,
    fileSize: 1,
    addedAt: new Date().toISOString(),
  }];
  project.timeline.clips = [{
    id: 'c1',
    assetId: 'm1',
    type: 'video',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 100,
    inPoint: 0,
    outPoint: 100,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
  } as Clip];
  return project;
}

function optionsFor(outputPath: string, bakedTempDir?: string) {
  return {
    outputPath,
    format: 'mp4',
    quality: 'normal',
    ...(bakedTempDir ? { bakedTempDir } : {}),
  } as const;
}

/** An oversized graph forces the async filter-script temp-file path. */
function oversizedProject(base: Project): Project {
  const first = base.timeline.clips[0]!;
  return {
    ...base,
    timeline: {
      ...base.timeline,
      clips: Array.from({ length: 260 }, (_, i) => ({
        ...first,
        id: `cx-${i}`,
        startFrame: i * 10,
        durationFrames: 10,
        inPoint: 0,
        outPoint: 10,
      })),
    },
  };
}

async function freshBakedDir(name: string): Promise<string> {
  const dir = path.join(TMP, name);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'title.png'), Buffer.from('baked'));
  return dir;
}

async function expectGone(target: string): Promise<void> {
  await expect(fsp.stat(target)).rejects.toThrow();
}

beforeAll(async () => {
  await fsp.mkdir(TMP, { recursive: true });
  await fsp.writeFile(SOURCE, Buffer.from('fake-media'));
});

afterAll(async () => {
  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
});

describe('Exporter per-owner jobs (#137 Slice 3)', () => {
  it('runs parallel exports and cancels only the requesting owner’s job', async () => {
    const exporter = new Exporter();
    const project = projectWithClip();
    const outA = path.join(TMP, 'parallel-a.mp4');
    const outB = path.join(TMP, 'parallel-b.mp4');
    const sinkA = { send: vi.fn() };
    const sinkB = { send: vi.fn() };
    const base = spawned.length;

    const runA = exporter.export(project, optionsFor(outA), sinkA, 'own-a');
    const runB = exporter.export(project, optionsFor(outB), sinkB, 'own-b');
    // Preferred concurrency: one FFmpeg process per export, both in flight.
    expect(spawned.length - base).toBe(2);

    exporter.cancel('ghost-owner'); // unknown owner: nobody's job is touched
    exporter.cancel('own-a');
    expect(spawned[base]!.killed).toBe(1);
    expect(spawned[base + 1]!.killed).toBe(0);
    expect(sinkB.send).not.toHaveBeenCalledWith('export:error', expect.anything());

    spawned[base]!.emit('close', null);
    // A cancellation rejects with the dedicated error rather than resolving,
    // so the IPC wrapper can answer failure.
    await expect(runA).rejects.toBeInstanceOf(ExportCancelledError);
    expect(sinkA.send).toHaveBeenCalledWith('export:cancelled', { outputPath: outA });
    expect(sinkA.send).not.toHaveBeenCalledWith('export:complete', expect.anything());

    // A's cancel never flipped B's flag: exit 0 completes B normally.
    await fsp.writeFile(outB, Buffer.from('rendered'));
    spawned[base + 1]!.emit('close', 0);
    await runB;
    expect(sinkB.send).toHaveBeenCalledWith(
      'export:complete',
      expect.objectContaining({ outputPath: outB }),
    );
  });

  it('does not spawn when cancelled during oversized-graph preparation', async () => {
    const exporter = new Exporter();
    const project = oversizedProject(projectWithClip());
    const out = path.join(TMP, 'cancel-prep.mp4');
    const baked = await freshBakedDir('baked-cancel-prep');
    const sink = { send: vi.fn() };
    const base = spawned.length;
    // Track only the temp dirs THIS export creates (the prepare helper
    // reaches fs.mkdtemp through the same promises object), instead of
    // snapshotting the shared os.tmpdir() — parallel test workers create
    // palmier-filter-* dirs of their own between snapshots.
    const mkdtempSpy = vi.spyOn(fsp, 'mkdtemp');
    try {
      const run = exporter.export(
        project,
        { ...optionsFor(out, baked) },
        sink,
        'own-cancel-prep',
      );
      // The cancel lands while export() is suspended awaiting the async
      // script-file write — no process can exist yet.
      exporter.cancel('own-cancel-prep');
      await expect(run).rejects.toBeInstanceOf(ExportCancelledError);

      expect(spawned.length - base).toBe(0);
      expect(sink.send).toHaveBeenCalledWith('export:cancelled', { outputPath: out });
      // A cancellation must never be misreported as a finished export.
      expect(sink.send).not.toHaveBeenCalledWith('export:complete', expect.anything());
      await expectGone(out);
      await expectGone(baked);
      const createdDirs = await Promise.all(
        mkdtempSpy.mock.results.map((result) => result.value),
      );
      expect(createdDirs.length).toBeGreaterThan(0);
      for (const dir of createdDirs) {
        await expectGone(dir);
      }
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it('removes the filter-script and baked directories on normal completion', async () => {
    const exporter = new Exporter();
    const project = oversizedProject(projectWithClip());
    const out = path.join(TMP, 'complete-cleanup.mp4');
    const baked = await freshBakedDir('baked-complete');
    const sink = { send: vi.fn() };
    const base = spawned.length;
    const mkdtempSpy = vi.spyOn(fsp, 'mkdtemp');
    try {
      const run = exporter.export(
        project,
        optionsFor(out, baked),
        sink,
        'own-complete-cleanup',
      );
      // Oversized preparation is async; let it settle so the process spawns.
      await vi.waitFor(() => expect(spawned.length - base).toBe(1));
      const filterDirs = await Promise.all(
        mkdtempSpy.mock.results.map((result) => result.value),
      );
      expect(filterDirs.length).toBeGreaterThan(0);

      await fsp.writeFile(out, Buffer.from('rendered'));
      spawned[base]!.emit('close', 0);
      await run;

      for (const dir of filterDirs) await expectGone(dir);
      await expectGone(baked);
      expect(sink.send).toHaveBeenCalledWith(
        'export:complete',
        expect.objectContaining({ outputPath: out }),
      );
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it('removes both temp directories when the encode fails', async () => {
    const exporter = new Exporter();
    const project = oversizedProject(projectWithClip());
    const out = path.join(TMP, 'failed-cleanup.mp4');
    const baked = await freshBakedDir('baked-failed');
    const sink = { send: vi.fn() };
    const base = spawned.length;
    const mkdtempSpy = vi.spyOn(fsp, 'mkdtemp');
    try {
      const run = exporter.export(project, optionsFor(out, baked), sink, 'own-failed-cleanup');
      await vi.waitFor(() => expect(spawned.length - base).toBe(1));
      const filterDirs = await Promise.all(
        mkdtempSpy.mock.results.map((result) => result.value),
      );

      spawned[base]!.emit('close', 1);
      await expect(run).rejects.toThrow('FFmpeg exit code 1');

      for (const dir of filterDirs) await expectGone(dir);
      await expectGone(baked);
      expect(sink.send).not.toHaveBeenCalledWith('export:complete', expect.anything());
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it('keeps a second export’s directories and state when the old same-owner job is cancelled', async () => {
    // Same owner, two exports in sequence: the second replaces the owner's
    // map entry. The old job's settle sweep must only touch its own recorded
    // temp paths and must not delete the new job's baked directory or remove
    // the new job's map entry.
    const exporter = new Exporter();
    const project = projectWithClip();
    const outOld = path.join(TMP, 'seq-old.mp4');
    const outNew = path.join(TMP, 'seq-new.mp4');
    const bakedOld = await freshBakedDir('baked-seq-old');
    const bakedNew = await freshBakedDir('baked-seq-new');
    const sinkOld = { send: vi.fn() };
    const sinkNew = { send: vi.fn() };
    const base = spawned.length;

    const runOld = exporter.export(project, optionsFor(outOld, bakedOld), sinkOld, 'same-owner');
    expect(spawned.length - base).toBe(1);
    const oldProc = spawned[base]!;

    // The second export takes over the owner while the first is in flight.
    const runNew = exporter.export(project, optionsFor(outNew, bakedNew), sinkNew, 'same-owner');
    expect(spawned.length - base).toBe(2);
    const newProc = spawned[base + 1]!;

    // Cancel through the owner: the map slot now holds the NEW job, so the
    // signal reaches it alone — the old job is no longer addressable through
    // `cancel`, exactly as a session's cancel must never reach a superseded
    // run. What this pins is that the old job's eventual settle cannot turn
    // around and delete the new job's resources or its map entry.
    exporter.cancel('same-owner');
    expect(newProc.killed).toBe(1);
    expect(oldProc.killed).toBe(0);

    // Old job settles normally on its own — its sweep must not reach the new
    // job's directory, and the owner's map entry must still be the new job.
    await fsp.writeFile(outOld, Buffer.from('rendered-old'));
    oldProc.emit('close', 0);
    await runOld;
    await expectGone(bakedOld);
    // The new job's resources survive the old job's settle.
    await fsp.access(bakedNew);

    // Now let the cancelled new job close: it reports cancellation and only
    // its own baked directory is swept.
    newProc.emit('close', null);
    await expect(runNew).rejects.toBeInstanceOf(ExportCancelledError);
    await expectGone(bakedNew);
    expect(sinkNew.send).toHaveBeenCalledWith('export:cancelled', { outputPath: outNew });
    expect(sinkNew.send).not.toHaveBeenCalledWith('export:complete', expect.anything());
    expect(sinkOld.send).toHaveBeenCalledWith(
      'export:complete',
      expect.objectContaining({ outputPath: outOld }),
    );
  });

  it('never lets one session’s cancel touch another session’s temp directories', async () => {
    const exporter = new Exporter();
    const projectA = oversizedProject(projectWithClip());
    const projectB = oversizedProject(projectWithClip());
    const outA = path.join(TMP, 'sess-a.mp4');
    const outB = path.join(TMP, 'sess-b.mp4');
    const bakedA = await freshBakedDir('baked-sess-a');
    const bakedB = await freshBakedDir('baked-sess-b');
    const sinkA = { send: vi.fn() };
    const sinkB = { send: vi.fn() };
    const base = spawned.length;
    const mkdtempSpy = vi.spyOn(fsp, 'mkdtemp');
    try {
      const runA = exporter.export(projectA, optionsFor(outA, bakedA), sinkA, 'session-A');
      const runB = exporter.export(projectB, optionsFor(outB, bakedB), sinkB, 'session-B');
      // Both graphs are oversized, so each export awaits an async script
      // write before spawning; wait for both processes rather than racing
      // the preparation microtasks.
      await vi.waitFor(() => expect(spawned.length - base).toBe(2));
      const allFilterDirs = await Promise.all(
        mkdtempSpy.mock.results.map((result) => result.value),
      );
      expect(allFilterDirs.length).toBeGreaterThanOrEqual(2);

      exporter.cancel('session-A');
      expect(spawned[base]!.killed).toBe(1);
      expect(spawned[base + 1]!.killed).toBe(0);

      spawned[base]!.emit('close', null);
      await expect(runA).rejects.toBeInstanceOf(ExportCancelledError);

      // B keeps encoding and completes: its directories are intact until its
      // own settle, then swept by its own job — never by A's cancellation.
      await fsp.access(bakedB);
      await fsp.writeFile(outB, Buffer.from('rendered-b'));
      spawned[base + 1]!.emit('close', 0);
      await runB;
      await expectGone(bakedA);
      await expectGone(bakedB);
      for (const dir of allFilterDirs) await expectGone(dir);
      expect(sinkB.send).toHaveBeenCalledWith(
        'export:complete',
        expect.objectContaining({ outputPath: outB }),
      );
      expect(sinkA.send).not.toHaveBeenCalledWith('export:complete', expect.anything());
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  it('sweeps the baked directory even when a preflight check refuses the export', async () => {
    // The job (and its recorded temp paths) is registered before any check
    // that can reject, so an offline-media refusal can no longer leak the
    // renderer's baked-title directory.
    const exporter = new Exporter();
    const project = projectWithClip();
    const missing = path.join(TMP, 'does-not-exist.mp4');
    project.media = [{ ...project.media[0]!, path: missing }];
    const out = path.join(TMP, 'preflight-refused.mp4');
    const baked = await freshBakedDir('baked-preflight');
    const sink = { send: vi.fn() };
    const base = spawned.length;

    await expect(
      exporter.export(project, optionsFor(out, baked), sink, 'own-preflight'),
    ).rejects.toThrow(/offline/i);

    expect(spawned.length - base).toBe(0);
    await expectGone(baked);
    expect(sink.send).not.toHaveBeenCalledWith('export:complete', expect.anything());
  });

  it('resolves export:cancel from the sender’s session only', async () => {
    const project = projectWithClip();
    registerExportHandlers((sender) => {
      if (sender.id === 10) return { sessionId: 'exp-a', project };
      if (sender.id === 20) return { sessionId: 'exp-b', project };
      return null;
    });
    const winA = { webContents: { id: 10, send: vi.fn() } };
    const winB = { webContents: { id: 20, send: vi.fn() } };
    fromWebContents.mockImplementation((wc: { id: number }) => (wc.id === 10 ? winA : winB));
    const start = ipcHandlers.get('export:start')!;
    const cancel = ipcHandlers.get('export:cancel')!;
    const outA = path.join(TMP, 'ipc-a.mp4');
    const outB = path.join(TMP, 'ipc-b.mp4');
    const base = spawned.length;

    const runA = start({ sender: { id: 10 } }, optionsFor(outA));
    const runB = start({ sender: { id: 20 } }, optionsFor(outB));
    expect(spawned.length - base).toBe(2);

    // Session A cancels: only A's process dies.
    expect(cancel({ sender: { id: 10 } })).toEqual({ success: true });
    expect(spawned[base]!.killed).toBe(1);
    expect(spawned[base + 1]!.killed).toBe(0);

    // A sender with no session cancels nothing.
    expect(cancel({ sender: { id: 999 } })).toEqual({ success: true });
    expect(spawned[base + 1]!.killed).toBe(0);

    spawned[base]!.emit('close', null);
    const resA = await runA;
    // The IPC receipt for a cancellation is a failure, never a success.
    expect(resA).toEqual({ success: false, cancelled: true, error: 'Export cancelled' });
    expect(winA.webContents.send).toHaveBeenCalledWith('export:cancelled', { outputPath: outA });
    expect(winA.webContents.send).not.toHaveBeenCalledWith('export:complete', expect.anything());
    expect(winB.webContents.send).not.toHaveBeenCalledWith('export:cancelled', expect.anything());

    await fsp.writeFile(outB, Buffer.from('rendered'));
    spawned[base + 1]!.emit('close', 0);
    const resB = await runB;
    expect(resB).toEqual({ success: true, outputPath: outB });
    expect(winB.webContents.send).toHaveBeenCalledWith(
      'export:complete',
      expect.objectContaining({ outputPath: outB }),
    );
  });
});
