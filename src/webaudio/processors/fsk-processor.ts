/**
 * FSK AudioWorklet Processor - Thin wrapper for FSK operations
 *
 * キャンセル/リセットの意味論:
 * - modulate は AbortSignal で中止されると、変調状態を直ちに解放し
 *   AbortError で reject する。その後の新しい modulate は即座に開始できる。
 * - demodulate の待機中に中止されると、その待機者のウェイクアップコールバックと
 *   abort リスナーを取り除く。その後に到着したバイトは失われず、次の demodulate
 *   がそれを受け取れる。
 * - reset は送信中の変調、受信バッファ、すべての待機者を片付け、
 *   待機中の呼び出しはすべて AbortError で終了する。
 */

/// <reference path="./types.d.ts" />

// AudioWorkletGlobalScope provides sampleRate as a global variable
declare const sampleRate: number;

import { IAudioProcessor, IDataChannel } from '../../core';
import { FSKCore } from '../../modems/fsk';
import { ChunkedModulator } from '../chunked-modulator';
import { RingBuffer } from '../../utils';

interface WorkletMessage {
  id: string;
  type: 'configure' | 'modulate' | 'demodulate' | 'status' | 'reset' | 'abort';
  data?: any
}

/**
 * 中止可能な操作を外部から制御するための最小インターフェース。
 * MyAbortSignal が実装する。標準 AbortSignal のうち、このプロセッサが使う機能だけを定義する。
 */
interface AbortableSignal {
  readonly aborted: boolean;
  addEventListener(_type: 'abort', _listener: () => void, _options?: { once?: boolean }): void;
  removeEventListener(_type: 'abort', _listener: () => void): void;
  throwIfAborted(): void;
}

/**
 * Note:
 * AudioWorkletGlobalScope では標準の AbortController / AbortSignal が利用できません。
 * そのため、キャンセル制御には独自実装の MyAbortController / MyAbortSignal を使用しています。
 *
 * 標準の AbortSignal と同じく、
 * - abort 済み signal に後から addEventListener したリスナーは即座に呼び出される
 * - { once: true } をサポートする
 * - リスナーは removeEventListener で解除できる
 */
class MyAbortSignal implements AbortableSignal {
  private _aborted = false;
  private listeners: (() => void)[] = [];
  onabort: (() => void) | null = null;

  get aborted() { return this._aborted; }

  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }) {
    if (type !== 'abort') return;
    // abort 済みの signal に後から登録されたリスナーは即座に実行する（標準 AbortSignal と同じ挙動）
    if (this._aborted) {
      listener();
      return;
    }
    const wrapped = options?.once
      ? () => {
          this.removeEventListener('abort', wrapped);
          listener();
        }
      : listener;
    this.listeners.push(wrapped);
  }

  removeEventListener(type: 'abort', listener: () => void) {
    if (type === 'abort') this.listeners = this.listeners.filter(l => l !== listener);
  }

  dispatchEvent() {
    this.onabort?.();
    const pending = this.listeners;
    this.listeners = [];
    for (const listener of pending) {
      listener();
    }
  }

  throwIfAborted() {
    if (this._aborted) throw new DOMException('Aborted', 'AbortError');
  }
}

class MyAbortController {
  signal = new MyAbortSignal();

  abort() {
    if (!this.signal.aborted) {
      (this.signal as any)._aborted = true;
      this.signal.dispatchEvent();
    }
  }
}

/** demodulate の待機者1件分の状態 */
interface DemodWaiter {
  /** この待機者専用の中止コントローラ */
  controller: MyAbortController;
  /** データ到着時に resolve、中止/リセット時に reject で完了させる */
  settle: (_isResolve: boolean, _error?: Error) => void;
}

export class FSKProcessor extends AudioWorkletProcessor implements IAudioProcessor, IDataChannel {
  private fskCore: FSKCore;
  private demodulatedBuffer: RingBuffer<Uint8Array>;
  private pendingModulation: ChunkedModulator | null = null;
  /** 変調完了を待っている modulate() の resolve コールバック */
  private modulationWaitCallback: (() => void) | null = null;
  /** 現在の変調を識別するためのトークン（完了コールバックと abort の二重発火を防ぐ） */
  private modulationToken: object | null = null;
  /** ポートの abort メッセージから現在の変調を中止するためのコントローラ */
  private modulationAbort: MyAbortController | null = null;
  /** データ到着を待っている demodulate() の待機者キュー（先入れ先出し） */
  private demodWaiters: DemodWaiter[] = [];
  /** ポートの abort メッセージから受信待機を中止するためのコントローラ集合 */
  private demodControllers = new Set<MyAbortController>();
  private instanceName: string;

  private samplesGenerated = 0;
  private hasLoggedAudioInput = false;
  private processDemodulationCallCount = 0;

  constructor(options?: AudioWorkletNodeOptions) {
    super();

    // Extract instance name from processorOptions
    this.instanceName = options?.processorOptions?.name || 'unnamed';

    console.log(`[FSKProcessor:${this.instanceName}] Initialized with sample rate:`, sampleRate);

    // Initialize FSK core (will be configured via message)
    this.fskCore = new FSKCore();

    // 復調されたデータを保持するリングバッファ
    this.demodulatedBuffer = new RingBuffer(Uint8Array, 1024);

    this.port.onmessage = this.handleMessage.bind(this);
  }

  /**
   * 変調を開始し、全サンプルが出力され終えるまで待機する。
   * signal が中止された場合は変調状態を解放し AbortError で reject する。
   * 中止後も新しい modulate 呼び出しは即座に開始できる。
   */
  async modulate(data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void> {
    console.log(`[FSKProcessor:${this.instanceName}] modulate() called with ${data.length} bytes: [${Array.from(data).map(b => `0x${b.toString(16).padStart(2, '0')}`).join(', ')}]`);

    const signal = options?.signal as unknown as AbortableSignal | undefined;
    // ポート経由の呼び出しでは常に MyAbortSignal が渡される
    if (!signal) {
      throw new Error('Modulation requires an AbortSignal');
    }

    // 開始前に中止済みなら、何の状態も作らずに失敗する
    signal.throwIfAborted();

    if (this.pendingModulation) {
      throw new Error('Modulation already in progress');
    }

    const token = {};
    this.modulationToken = token;

    // 外部から resolve/reject を制御できる deferred。
    // executor は new Promise の呼び出し時に同期実行されるため、
    // この直後から resolveModulation/rejectModulation は実際の resolve/reject を指す。
    let resolveModulation: () => void = () => {};
    let rejectModulation: (_error: Error) => void = () => {};
    const completion: Promise<void> = new Promise<void>((resolve, reject) => {
      resolveModulation = resolve;
      rejectModulation = reject;
    });

    // この変調がすでに完了/中止で確定したかどうか。
    // token は reset で外部からクリアされるため、二重確定防止はこのフラグで行う。
    let settled = false;

    // 待機中に中止された場合（startModulation の await 中も含む）
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      // reset が先に状態を解放している場合もあるため、token が一致する時だけ
      // ここで解放する。不一致でも reject は行い、await 中の呼び出しを確実に終わらせる。
      if (this.modulationToken === token) {
        console.warn(`[FSKProcessor:${this.instanceName}] Modulation aborted`);
        this.releaseModulation();
      }
      rejectModulation(this.createAbortError('FSK Processor Modulation aborted'));
    };

    // 変調完了時のコールバックを同期的に登録する
    this.modulationWaitCallback = () => {
      if (settled) return;
      if (this.modulationToken !== token) return;
      settled = true;
      signal.removeEventListener('abort', handleAbort);
      this.modulationWaitCallback = null;
      this.modulationToken = null;
      this.pendingModulation = null;
      this.modulationAbort = null;
      resolveModulation();
    };

    const chunkedModulator = new ChunkedModulator(this.fskCore);
    this.pendingModulation = chunkedModulator;
    await chunkedModulator.startModulation(data);

    // startModulation の await 中に中止されたケースをここで拾う
    signal.addEventListener('abort', handleAbort, { once: true });
    if (signal.aborted) {
      handleAbort();
    }

    // 空データは出力するサンプルがないので、待機せずに完了扱いとする
    if (!chunkedModulator.isModulating()) {
      if (!settled) {
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        this.modulationWaitCallback = null;
        this.pendingModulation = null;
        this.modulationToken = null;
        this.modulationAbort = null;
        resolveModulation();
      }
      return completion;
    }

    return completion;
  }

  /**
   * 復調済みバイトを取得する。バッファが空の場合は、データが届くか
   * signal が中止されるまで待機する。
   * 待機中に中止されても、その後に到着したバイトはバッファに保持され、
   * 次の demodulate 呼び出しがそれを受け取れる。
   */
  async demodulate(options?: { signal?: AbortSignal }): Promise<Uint8Array> {
    const externalSignal = options?.signal as unknown as AbortableSignal | undefined;
    if (!externalSignal) {
      throw new Error('Demodulation requires an AbortSignal');
    }

    // バッファが空の間、データ到着か中止まで待機する。
    // 他の待機者が先にバッファを消費して空になった場合は、同じ待機者を
    // 再度キューへ入れて待ち直す（ループごとに待機者オブジェクトは作り直す）。
    while (this.demodulatedBuffer.length === 0) {
      externalSignal.throwIfAborted();

      await new Promise<void>((resolve, reject) => {
        const controller = new MyAbortController();
        const internalSignal = controller.signal;
        // 1回だけ確定させる。abort と reset、データ到着が競合しても
        // 重複して resolve/reject しないためのガード
        let waiterSettled = false;

        const waiter: DemodWaiter = {
          controller,
          settle: (isResolve, error) => {
            if (waiterSettled) return;
            waiterSettled = true;
            internalSignal.removeEventListener('abort', onInternalAbort);
            externalSignal.removeEventListener('abort', onExternalAbort);
            this.removeDemodWaiter(waiter);
            if (isResolve) {
              resolve();
            } else {
              reject(error);
            }
          }
        };

        const onInternalAbort = () => {
          waiter.settle(false, this.createAbortError('Demodulation aborted'));
        };

        // 外部 signal の中止を、この待機者専用のコントローラへ伝える
        const onExternalAbort = () => {
          if (!controller.signal.aborted) controller.abort();
        };

        internalSignal.addEventListener('abort', onInternalAbort, { once: true });
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        this.demodWaiters.push(waiter);
      });
    }

    // 待機解除後（データ到着後）にバッファの全バイトを取り出す
    const finalAvailableBytes = this.demodulatedBuffer.length;
    const demodulatedBytes = new Uint8Array(finalAvailableBytes);

    for (let i = 0; i < finalAvailableBytes; i++) {
      const byte = this.demodulatedBuffer.remove();
      demodulatedBytes[i] = byte;
    }

    return demodulatedBytes;
  }

  /**
   * 全状態をリセットする。
   * - 送信待ち/送信中の変調を中止する
   * - 受信バッファを空にする
   * - すべての待機中 modulate/demodulate 呼び出しを AbortError で終了する
   * リセット後は pendingModulation が false、バッファ長 0 となり、
   * 新しい送受信を直ちに開始できる。
   */
  async reset(): Promise<void> {
    console.log(`[FSKProcessor:${this.instanceName}] Resetting FSKProcessor state`);

    const resetError = this.createAbortError('FSKProcessor reset');

    // 送信中の変調を中止する。
    // コントローラの abort で signal のリスナー（handleAbort）を発火させ、
    // 待機中の modulate Promise を AbortError で reject する。
    // handleAbort は settled フラグで冪等になっており、token が一致すれば
    // 自前で状態を解放する。ここでは abort を先に発火し、その後に
    // 取りこぼした状態がないよう releaseModulation で仕上げる。
    const modulationController = this.modulationAbort;
    modulationController?.abort();
    this.releaseModulation();

    // 受信バッファを空にする
    this.demodulatedBuffer.clear();

    // すべての受信待機者を AbortError で終了する。
    // settle は冪等なので、直後の abort イベントで二重に reject されない。
    const waiters = this.demodWaiters;
    this.demodWaiters = [];
    for (const waiter of waiters) {
      waiter.settle(false, resetError);
    }
    // ポート経由の demodulate メッセージに紐づくコントローラも中止状態にする
    for (const controller of this.demodControllers) {
      controller.abort();
    }
  }

  private createAbortError(message: string): Error {
    // AudioWorkletGlobalScope でも Node でも DOMException は利用可能
    return new DOMException(message, 'AbortError');
  }

  /** 変調に関する状態をすべて解放する（待機コールバックの呼び出しは行わない） */
  private releaseModulation(): void {
    this.pendingModulation?.cancel();
    this.pendingModulation = null;
    this.modulationWaitCallback = null;
    this.modulationToken = null;
    this.modulationAbort = null;
    this.samplesGenerated = 0;
  }

  private removeDemodWaiter(waiter: DemodWaiter): void {
    const index = this.demodWaiters.indexOf(waiter);
    if (index >= 0) this.demodWaiters.splice(index, 1);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const output = outputs[0];

    // Handle input for demodulation
    if (input?.[0]) {
      this.demodulateFrom(input[0]);
    }

    // Handle output for modulation
    if (output?.[0]) {
      this.modulateTo(output[0]);
    }

    return true;
  }

  private async handleMessage(event: MessageEvent<WorkletMessage>) {
    const { id, type, data } = event.data;

    try {
      switch (type) {
        case 'configure':
          try {
            this.fskCore.configure(data.config);
            console.log(`[FSKProcessor:${this.instanceName}] FSKCore configured successfully, ready:`, this.fskCore.isReady());
            this.port.postMessage({ id, type: 'result', data: { success: true } });
          } catch (configError) {
            console.error(`[FSKProcessor:${this.instanceName}] Configuration error:`, configError);
            throw configError;
          }
          break;
        case 'reset': {
          console.log(`[FSKProcessor:${this.instanceName}] Resetting FSKProcessor state`);
          await this.reset();
          this.port.postMessage({ id, type: 'result', data: { success: true } });
          break;
        }

        case 'abort': {
          // 現在進行中のすべての操作（変調1件 + 受信待機すべて）を中止する
          console.warn(`[FSKProcessor:${this.instanceName}] Received abort signal`);
          this.modulationAbort?.abort();
          for (const controller of [...this.demodControllers]) {
            controller.abort();
          }
          if (id) this.port.postMessage({ id, type: 'result', data: { success: true } });
          break;
        }

        case 'modulate': {
          // この操作専用のコントローラ。abort メッセージで中止できるよう保持する
          const controller = new MyAbortController();
          this.modulationAbort = controller;
          try {
            // MyAbortSignal はこのプロセッサ内で AbortSignal の代替として動作する
            await this.modulate(new Uint8Array(data.bytes), { signal: controller.signal as unknown as AbortSignal });
            // Clear receive buffer after modulation to avoid self-reception
            this.demodulatedBuffer.clear();
            this.port.postMessage({ id, type: 'result', data: { success: true } });
          } finally {
            if (this.modulationAbort === controller) this.modulationAbort = null;
          }
          break;
        }

        case 'demodulate': {
          // この操作専用のコントローラを生成し、abort メッセージで中止できるようにする
          const controller = new MyAbortController();
          this.demodControllers.add(controller);
          try {
            // MyAbortSignal はこのプロセッサ内で AbortSignal の代替として動作する
            const demodulatedBytes = await this.demodulate({ signal: controller.signal as unknown as AbortSignal });
            this.port.postMessage({ id, type: 'result', data: { bytes: Array.from(demodulatedBytes) } });
          } finally {
            this.demodControllers.delete(controller);
          }
          break;
        }

        case 'status': {
          // Send detailed status including debug info
          const fskStatus = this.fskCore.getStatus();
          this.port.postMessage({
            id,
            type: 'result',
            data: {
              demodulatedBufferLength: this.demodulatedBuffer.length,
              pendingModulation: !!this.pendingModulation,
              fskCoreReady: this.fskCore.isReady(),
              processDemodulationCallCount: this.processDemodulationCallCount,
              ...fskStatus
            }
          });
          break;
        }

        default:
          throw new Error(`Unknown message type: ${type}`);
      }
    } catch (error) {
      this.port.postMessage({
        id,
        type: 'error',
        data: {
          name: error instanceof Error ? error.name : undefined,
          message: error instanceof Error ? error.message : String(error)
        }
      });
    }
  }

  private demodulateFrom(inputSamples: Float32Array): void {
    // Check if we're receiving audio data (log only once)
    const hasNonZero = inputSamples.some(sample => Math.abs(sample) > 0.001);
    if (hasNonZero && !this.hasLoggedAudioInput) {
      this.hasLoggedAudioInput = true;
    }

    // Direct processing: pass audio samples directly to FSKCore
    // FSKCore handles all buffering and stream processing internally
    this.processDemodulation(inputSamples);
  }

  private modulateTo(outputSamples: Float32Array): void {
    // Fill output with zeros first
    outputSamples.fill(0);

    // Generate modulated signal directly to output
    if (this.pendingModulation) {
      const result = this.pendingModulation.getNextSamples(outputSamples.length);

      if (result) {
        this.samplesGenerated += result.signal.length;

        // Copy signal directly to output buffer
        outputSamples.set(result.signal);

        // Check if modulation is complete
        if (result.isComplete) {
          this.samplesGenerated = 0; // Reset for next modulation
          const callback = this.modulationWaitCallback;
          // コールバック内部で状態をクリアするため、ここではまだ消さない。
          // 先にトークンを null にすると、コールバックのガード（token 一致確認）が
          // 失敗して完了が取りこぼされる。
          this.pendingModulation = null;
          // 待機中の modulate Promise を完了させる。
          // コールバックは token 一致を確認してから残りの状態をクリアし resolve する。
          // abort 済み（コールバックが null）なら何もしないので二重発火しない。
          callback?.();
        }
      }
    }
  }

  private async processDemodulation(inputSamples: Float32Array): Promise<void> {
    // Check if FSKCore is ready before processing
    if (!this.fskCore.isReady()) {
      return; // Skip processing if not configured yet
    }

    this.processDemodulationCallCount++;

    try {
      // Direct processing: pass samples directly to FSKCore
      // FSKCore handles all internal buffering and stream processing
      const demodulated = await this.fskCore.demodulateData(inputSamples);

      // Always log when we get actual demodulation results
      if (demodulated && demodulated.length > 0) {
        // 復調したバイトをすべてバッファへ格納する。
        // 中止済みの待機者はキューから取り除かれている。
        // キュー内の全待機者を起こし、それぞれがバッファの残量を確認して
        // 読み出すか、空なら改めて待機し直す。これにより、まとめて到着した
        // バイトで複数の待機者を順に満たせる。各待機者は settle 時に自分自身を
        // キューから取り除くため、重複起動や取りこぼしは発生しない。
        for (const byte of demodulated) {
          this.demodulatedBuffer.put(byte);
        }

        const pendingWaiters = this.demodWaiters;
        this.demodWaiters = [];
        for (const waiter of pendingWaiters) {
          waiter.settle(true);
        }
      }
    } catch (error) {
      console.error(`[FSKProcessor:${this.instanceName}] Demodulation error:`, error);
    }
  }

}

// Register the processor
registerProcessor('fsk-processor', FSKProcessor);
