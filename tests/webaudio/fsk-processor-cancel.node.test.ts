/**
 * FSKProcessor キャンセル/リセット意味論の Node ポートメッセージ受け入れテスト
 *
 * 検証する内容:
 * - 長い変調を abort すると AbortError で失敗し、その後の modulate が
 *   "Modulation already in progress" にならず開始できる
 * - データなしで待機中の demodulate を abort しても、その後に到着したバイトは
 *   失われず、新しい demodulate がそのバイトを取得できる
 * - reset 後の status で pendingModulation=false、バッファ長 0
 * - 複数待機者・連続 abort でも重複起動やリスナーリーク、状態错乱が起きない
 * - 通常経路: 変調→復調で元のバイトが復元される
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

// 変調完走を含むテストは既定の5秒を超えることがあるため、タイムアウトを延長
vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

// AudioWorkletProcessor を Node 環境でモックする
class MockAudioWorkletProcessor {
  port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    postMessage: vi.fn()
  };
}

vi.stubGlobal('AudioWorkletProcessor', MockAudioWorkletProcessor);
vi.stubGlobal('registerProcessor', vi.fn());
vi.stubGlobal('sampleRate', 44100);

await import('../../src/webaudio/processors/fsk-processor.js');
const processorModule = await import('../../src/webaudio/processors/fsk-processor.js') as any;
const FSKProcessor = processorModule.FSKProcessor;
const { FSKCore, DEFAULT_FSK_CONFIG } = await import('../../src/modems/fsk.js');

const TEST_CONFIG = { ...DEFAULT_FSK_CONFIG, sampleRate: 44100, baudRate: 300 };
const CHUNK = 128;
// この設定での 1 バイトあたりサンプル数は約 1500（≈12 chunk）。
// 100 バイト級の変調でも完走できる十分な上限
const PUMP_ITERATIONS = 3000;

/** ポートへメッセージを送り、postMessage された結果を収集するヘルパ */
function createHarness(processor: any) {
  const port = processor.port;
  const replies = new Map<string, any[]>();

  port.postMessage = vi.fn((message: any) => {
    const list = replies.get(message.id) ?? [];
    list.push(message);
    replies.set(message.id, list);
  });

  const send = (message: any): Promise<void> => port.onmessage({ data: message } as MessageEvent);

  /** 該当 id の返信（result/error）が届くまで待つ */
  const waitForReply = async (id: string): Promise<any> => {
    for (let i = 0; i < 400; i++) {
      const list = replies.get(id);
      if (list) {
        const reply = list.find(m => m.type === 'result' || m.type === 'error');
        if (reply) return reply;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for reply to ${id}`);
  };

  const sendAndWait = async (message: any): Promise<any> => {
    const pending = send(message);
    const reply = await waitForReply(message.id);
    await pending;
    return reply;
  };

  const clearReplies = () => replies.clear();

  return { port, send, waitForReply, sendAndWait, clearReplies, replies };
}

/** process() の出力バッファだけを回して変調を進め、完了したら終了する */
async function pumpOutputUntilIdle(processor: any, maxIterations = PUMP_ITERATIONS): Promise<void> {
  for (let i = 0; i < maxIterations; i++) {
    if (!processor.pendingModulation) return;
    processor.process([[]], [[new Float32Array(CHUNK)]]);
    await Promise.resolve();
  }
}

/** 変調が開始されて pendingModulation が立つまで待つ */
async function waitForModulationStarted(processor: any): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (processor.pendingModulation) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('modulation did not start');
}

/** 受信待機キューが指定件数になるまで待つ */
async function waitForWaiters(processor: any, count: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (processor.demodWaiters.length === count) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`expected ${count} demodulate waiters, got ${processor.demodWaiters.length}`);
}

/** 音声サンプルを process() の入力へ CHUNK 単位で流し込む */
async function feedInput(processor: any, signal: Float32Array): Promise<void> {
  for (let offset = 0; offset < signal.length; offset += CHUNK) {
    const slice = signal.slice(offset, Math.min(offset + CHUNK, signal.length));
    processor.process([[slice]], [[]]);
    // processDemodulation は async なのでマイクロタスク/タイマーを進める
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  // 末尾の非同期処理を収束させる
  await new Promise(resolve => setTimeout(resolve, 20));
}

describe('FSKProcessor cancellation/reset semantics (port messages)', () => {
  let processor: any;
  let harness: ReturnType<typeof createHarness>;

  beforeEach(async () => {
    processor = new FSKProcessor();
    harness = createHarness(processor);
    const configureReply = await harness.sendAndWait({
      id: 'configure',
      type: 'configure',
      data: { config: TEST_CONFIG }
    });
    expect(configureReply.type).toBe('result');
    harness.clearReplies();
  });

  test('modulate abort rejects with AbortError and a following modulate starts cleanly', async () => {
    // 十分長いデータで変調を開始（process() を回さなければ完了しない）
    const longData = new Array(100).fill(0x41);
    const firstDone = harness.send({ id: 'mod-1', type: 'modulate', data: { bytes: longData } });
    await waitForModulationStarted(processor);

    // abort を送信
    const abortReply = await harness.sendAndWait({ id: 'abort-1', type: 'abort', data: {} });
    expect(abortReply.data.success).toBe(true);

    const errorReply = await harness.waitForReply('mod-1');
    expect(errorReply.type).toBe('error');
    // AbortError として識別できること（name と message の両方）
    expect(errorReply.data.name).toBe('AbortError');
    expect(errorReply.data.message).toMatch(/aborted/i);
    await firstDone;

    // 変調状態が解放されていること
    expect(processor.pendingModulation).toBeNull();

    // 直後に新しい変調を開始できる（already in progress エラーにならない）
    const secondDone = harness.send({ id: 'mod-2', type: 'modulate', data: { bytes: [0x42, 0x43] } });
    await waitForModulationStarted(processor);

    // 完走させて result が返ることを確認
    await pumpOutputUntilIdle(processor);
    const secondReply = await harness.waitForReply('mod-2');
    expect(secondReply.type).toBe('result');
    expect(secondReply.data.success).toBe(true);
    await secondDone;
    expect(processor.pendingModulation).toBeNull();
  });

  test('aborting a waiting demodulate does not swallow bytes arriving afterwards', async () => {
    // データがない状態で demodulate を開始 → 待機状態になる
    const firstDone = harness.send({ id: 'demod-1', type: 'demodulate', data: {} });
    await waitForWaiters(processor, 1);

    // 待機中に abort
    await harness.sendAndWait({ id: 'abort-1', type: 'abort', data: {} });
    const errorReply = await harness.waitForReply('demod-1');
    expect(errorReply.type).toBe('error');
    expect(errorReply.data.name).toBe('AbortError');
    await firstDone;

    // 待機者が取り除かれていること
    expect(processor.demodWaiters.length).toBe(0);

    // abort 後にバイトが到着（実際の復調経路でバッファへ入る）
    const sourceCore = new FSKCore();
    sourceCore.configure(TEST_CONFIG);
    const expectedBytes = new Uint8Array([0x48, 0x65, 0x6c]); // "Hel"
    const signal = await sourceCore.modulateData(expectedBytes);
    await feedInput(processor, signal);

    // バイトが保持されている（abort で失われていない）
    expect(processor.demodulatedBuffer.length).toBeGreaterThan(0);

    // 新しい demodulate がそのバイトを取得できる
    const reply = await harness.sendAndWait({ id: 'demod-2', type: 'demodulate', data: {} });
    expect(reply.type).toBe('result');
    expect(reply.data.bytes.length).toBeGreaterThan(0);

    // 取得後はバッファが空になる
    expect(processor.demodulatedBuffer.length).toBe(0);
  });

  test('reset clears pending modulation, receive buffer and all waiters, ending them with AbortError', async () => {
    // 変調を開始
    const modulateDone = harness.send({ id: 'mod-1', type: 'modulate', data: { bytes: new Array(50).fill(0x41) } });
    // 2件の受信待機をキューへ
    const demodDone1 = harness.send({ id: 'demod-1', type: 'demodulate', data: {} });
    const demodDone2 = harness.send({ id: 'demod-2', type: 'demodulate', data: {} });

    await waitForModulationStarted(processor);
    await waitForWaiters(processor, 2);

    // バッファにもデータを入れておく
    processor.demodulatedBuffer.put(0x11, 0x22);
    expect(processor.demodulatedBuffer.length).toBe(2);

    const resetReply = await harness.sendAndWait({ id: 'reset-1', type: 'reset', data: {} });
    expect(resetReply.data.success).toBe(true);

    // すべての保留呼び出しが AbortError で終了する
    const modError = await harness.waitForReply('mod-1');
    expect(modError.type).toBe('error');
    expect(modError.data.name).toBe('AbortError');
    const demodError1 = await harness.waitForReply('demod-1');
    expect(demodError1.data.name).toBe('AbortError');
    const demodError2 = await harness.waitForReply('demod-2');
    expect(demodError2.data.name).toBe('AbortError');
    await Promise.all([modulateDone, demodDone1, demodDone2]);

    // 待機者・変調状態・バッファがすべてクリア
    expect(processor.demodWaiters.length).toBe(0);
    expect(processor.pendingModulation).toBeNull();

    const statusReply = await harness.sendAndWait({ id: 'status-1', type: 'status', data: {} });
    expect(statusReply.data.pendingModulation).toBe(false);
    expect(statusReply.data.demodulatedBufferLength).toBe(0);

    // reset 後も新しい変調がすぐ開始できる
    const nextDone = harness.send({ id: 'mod-2', type: 'modulate', data: { bytes: [0x44] } });
    await waitForModulationStarted(processor);
    await pumpOutputUntilIdle(processor);
    const nextReply = await harness.waitForReply('mod-2');
    expect(nextReply.type).toBe('result');
    await nextDone;
  });

  test('multiple waiters: bytes arriving once wake waiters without duplicate wakeups or lost data', async () => {
    // 3件の受信待機
    const done1 = harness.send({ id: 'demod-1', type: 'demodulate', data: {} });
    const done2 = harness.send({ id: 'demod-2', type: 'demodulate', data: {} });
    const done3 = harness.send({ id: 'demod-3', type: 'demodulate', data: {} });
    await waitForWaiters(processor, 3);

    // 2バイトだけ到着し、processDemodulation と同じく全待機者を起こす
    processor.demodulatedBuffer.put(0xaa, 0xbb);
    const firstBatch = processor.demodWaiters;
    processor.demodWaiters = [];
    for (const waiter of firstBatch) waiter.settle(true);

    // 1件目はバイトを取得して完了
    const reply1 = await harness.waitForReply('demod-1');
    expect(reply1.data.bytes).toEqual([0xaa, 0xbb]);
    await done1;

    // 2/3件目はバッファが空なので再び待機キューへ入っている
    await waitForWaiters(processor, 2);

    // さらに1バイト到着で全待機者が起き、1件が取得、もう1件は再待機
    processor.demodulatedBuffer.put(0xcc);
    const secondBatch = processor.demodWaiters;
    processor.demodWaiters = [];
    for (const waiter of secondBatch) waiter.settle(true);

    // 2件のうち1件だけがバイトを取得して result を返す。
    // 再待機に入った側はまだ返信しないので、短くポーリングして result だけ集める
    const dataReplies: any[] = [];
    for (let i = 0; i < 50; i++) {
      for (const id of ['demod-2', 'demod-3']) {
        const list = harness.replies.get(id) ?? [];
        const result = list.find(m => m.type === 'result' && m.data.bytes.length > 0);
        if (result && !dataReplies.includes(result)) dataReplies.push(result);
      }
      if (dataReplies.length === 1) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(dataReplies.length).toBe(1);
    expect(dataReplies[0].data.bytes).toEqual([0xcc]);

    // 1件はまだ待機し直している
    await waitForWaiters(processor, 1);

    // 残った待機者を abort で AbortError 終了させ、キューが空になることを確認
    await harness.sendAndWait({ id: 'abort-1', type: 'abort', data: {} });
    await Promise.all([done2, done3].map(p => p.catch(() => {})));
    expect(processor.demodWaiters.length).toBe(0);

    // abort で終わった待機者のエラーが AbortError で届いている
    const abortReplies = ['demod-2', 'demod-3']
      .map(id => harness.replies.get(id) ?? [])
      .flat()
      .filter(m => m.type === 'error');
    expect(abortReplies.length).toBeGreaterThanOrEqual(1);
    for (const reply of abortReplies) {
      expect(reply.data.name).toBe('AbortError');
    }
  });

  test('consecutive aborts do not corrupt state or leak listeners', async () => {
    // 変調を開始 → abort を連投
    const modulateDone = harness.send({ id: 'mod-1', type: 'modulate', data: { bytes: new Array(50).fill(0x41) } });
    await waitForModulationStarted(processor);

    await harness.sendAndWait({ id: 'abort-1', type: 'abort', data: {} });
    await harness.sendAndWait({ id: 'abort-2', type: 'abort', data: {} });
    await harness.sendAndWait({ id: 'abort-3', type: 'abort', data: {} });

    const modError = await harness.waitForReply('mod-1');
    expect(modError.data.name).toBe('AbortError');
    await modulateDone;

    // 状態がクリーンなままであること
    expect(processor.pendingModulation).toBeNull();
    expect(processor.demodWaiters.length).toBe(0);

    // 受信側でも連続 abort
    const demodDone = harness.send({ id: 'demod-1', type: 'demodulate', data: {} });
    await waitForWaiters(processor, 1);
    const internalSignal = processor.demodWaiters[0].controller.signal;
    const listenerCountBefore = internalSignal.listeners.length;
    expect(listenerCountBefore).toBeGreaterThan(0);

    await harness.sendAndWait({ id: 'abort-4', type: 'abort', data: {} });
    await harness.sendAndWait({ id: 'abort-5', type: 'abort', data: {} });
    const demodError = await harness.waitForReply('demod-1');
    expect(demodError.data.name).toBe('AbortError');
    await demodDone;

    // リスナーが残っていないこと、待機者も消えていること
    expect(internalSignal.listeners.length).toBe(0);
    expect(processor.demodWaiters.length).toBe(0);
  });

  test('normal path: full modulation then demodulation recovers the original bytes', async () => {
    const originalBytes = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f]); // "Hello"

    // 変調を最後まで process() で出力し、生成された音声を集める
    const modDone = harness.send({ id: 'mod-1', type: 'modulate', data: { bytes: Array.from(originalBytes) } });
    await waitForModulationStarted(processor);

    const outputSamples: number[] = [];
    for (let i = 0; i < PUMP_ITERATIONS && processor.pendingModulation; i++) {
      const out = [new Float32Array(CHUNK)];
      processor.process([[]], [out]);
      for (const sample of out[0]) outputSamples.push(sample);
      await Promise.resolve();
    }
    const modReply = await harness.waitForReply('mod-1');
    expect(modReply.type).toBe('result');
    await modDone;
    expect(outputSamples.length).toBeGreaterThan(0);

    // 新しいプロセッサ（受信側）へ音声を流して復調させる。
    // 既存契約では demodulate は最初のバイトで起動するため、全サンプルを
    // 流し切ってフレーム終端（EOD）まで処理した後に demodulate を発行する。
    const receiver = new FSKProcessor();
    const receiverHarness = createHarness(receiver);
    const configureReply = await receiverHarness.sendAndWait({
      id: 'configure',
      type: 'configure',
      data: { config: TEST_CONFIG }
    });
    expect(configureReply.type).toBe('result');

    await feedInput(receiver, new Float32Array(outputSamples));
    // EOD 検出とバッファ格納が収束するまで待つ
    expect(receiver.demodulatedBuffer.length).toBeGreaterThan(0);

    const demodReply = await receiverHarness.sendAndWait({ id: 'demod-1', type: 'demodulate', data: {} });
    expect(demodReply.type).toBe('result');

    const recovered = new Uint8Array(demodReply.data.bytes);
    expect(Array.from(recovered)).toEqual(Array.from(originalBytes));
  });

  test('modulate/demodulate with an already-aborted signal fail without occupying state', async () => {
    // 中止済み signal を最小モックで用意
    const abortedSignal = {
      aborted: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      throwIfAborted: () => {
        throw new DOMException('Aborted', 'AbortError');
      }
    };

    await expect(processor.modulate(new Uint8Array([0x41]), { signal: abortedSignal as any }))
      .rejects.toMatchObject({ name: 'AbortError' });
    // 変調状態は何も作られていない
    expect(processor.pendingModulation).toBeNull();

    await expect(processor.demodulate({ signal: abortedSignal as any }))
      .rejects.toMatchObject({ name: 'AbortError' });
    // 待機者も増えていない
    expect(processor.demodWaiters.length).toBe(0);

    // 直後に通常の変調が問題なく開始できる
    const done = harness.send({ id: 'mod-1', type: 'modulate', data: { bytes: [0x42] } });
    await waitForModulationStarted(processor);
    await pumpOutputUntilIdle(processor);
    const reply = await harness.waitForReply('mod-1');
    expect(reply.type).toBe('result');
    await done;
  });
});
