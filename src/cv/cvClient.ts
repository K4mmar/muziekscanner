import { getOpenCv, processRawCapture } from './cvPipeline';
import type {
  CvWorkerInboundMessage,
  CvWorkerOutboundMessage,
} from '../workers/cv.worker';
import type { CvProcessRequest, CvProcessResponse } from '../types/scanner';

export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

export interface CvBatchProgress {
  completed: number;
  total: number;
  currentRequestId: string;
  currentRawCaptureId: string;
}

export interface CvClientOptions {
  workerFactory?: () => WorkerLike;
  /** When true (or auto-detected when Worker is undefined), executes via processRawCapture in-process */
  fallbackInProcess?: boolean;
}

export interface CvClient {
  init(): Promise<void>;
  processCapture(request: CvProcessRequest): Promise<CvProcessResponse>;
  processBatch(
    requests: CvProcessRequest[],
    onProgress?: (progress: CvBatchProgress) => void,
    options?: { signal?: AbortSignal },
  ): Promise<CvProcessResponse[]>;
  terminate(): void;
}

interface PendingEntry<T> {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function defaultWorkerFactory(): WorkerLike {
  return new Worker(new URL('../workers/cv.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WorkerLike;
}

export function createCvClient(options: CvClientOptions = {}): CvClient {
  let worker: WorkerLike | null = null;
  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let terminated = false;
  let queue: Promise<void> = Promise.resolve();

  const pendingInit = new Map<string, PendingEntry<void>>();
  const pendingProcess = new Map<string, PendingEntry<CvProcessResponse>>();

  function shouldUseInProcess(): boolean {
    if (options.fallbackInProcess !== undefined) {
      return options.fallbackInProcess;
    }
    if (options.workerFactory) {
      return false;
    }
    return typeof Worker === 'undefined';
  }

  function rejectAllPending(error: Error): void {
    for (const entry of pendingInit.values()) {
      entry.reject(error);
    }
    pendingInit.clear();

    for (const entry of pendingProcess.values()) {
      entry.reject(error);
    }
    pendingProcess.clear();
  }

  function ensureWorker(): WorkerLike {
    if (worker) {
      return worker;
    }
    const factory = options.workerFactory ?? defaultWorkerFactory;
    const instance = factory();

    instance.onmessage = (event: MessageEvent<CvWorkerOutboundMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || !('type' in msg)) {
        return;
      }

      if (msg.type === 'READY') {
        const key = msg.requestId ?? '__default_init__';
        const entry = pendingInit.get(key);
        if (entry) {
          pendingInit.delete(key);
          entry.resolve();
        }
        return;
      }

      if (msg.type === 'INIT_ERROR') {
        const key = msg.requestId ?? '__default_init__';
        const entry = pendingInit.get(key);
        if (entry) {
          pendingInit.delete(key);
          entry.reject(new Error(msg.error));
        }
        return;
      }

      if (msg.type === 'RESULT') {
        const entry = pendingProcess.get(msg.response.requestId);
        if (entry) {
          pendingProcess.delete(msg.response.requestId);
          entry.resolve(msg.response);
        }
      }
    };

    instance.onerror = (event: ErrorEvent) => {
      const error = new Error(
        event?.message || 'Onverwachte fout in CV Web Worker.',
      );
      initialized = false;
      initPromise = null;
      rejectAllPending(error);
    };

    worker = instance;
    return instance;
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(async () => {
      if (terminated) {
        throw new Error('CV worker is beëindigd.');
      }
      return task();
    });
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function init(): Promise<void> {
    if (terminated) {
      throw new Error('CV worker is beëindigd.');
    }
    if (initialized) {
      return;
    }
    if (initPromise) {
      return initPromise;
    }

    initPromise = (async () => {
      if (shouldUseInProcess()) {
        await getOpenCv();
        if (terminated) {
          throw new Error('CV worker is beëindigd.');
        }
        initialized = true;
        return;
      }

      const instance = ensureWorker();
      const requestId = `init_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      await new Promise<void>((resolve, reject) => {
        pendingInit.set(requestId, { resolve, reject });
        const msg: CvWorkerInboundMessage = { type: 'INIT', requestId };
        try {
          instance.postMessage(msg);
        } catch (err) {
          pendingInit.delete(requestId);
          reject(err);
        }
      });

      initialized = true;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });

    return initPromise;
  }

  async function processCapture(
    request: CvProcessRequest,
  ): Promise<CvProcessResponse> {
    if (terminated) {
      return Promise.reject(new Error('CV worker is beëindigd.'));
    }

    return enqueue(async () => {
      await init();
      if (terminated) {
        throw new Error('CV worker is beëindigd.');
      }

      if (shouldUseInProcess()) {
        return processRawCapture(request);
      }

      const instance = ensureWorker();
      return new Promise<CvProcessResponse>((resolve, reject) => {
        pendingProcess.set(request.requestId, { resolve, reject });
        const msg: CvWorkerInboundMessage = { type: 'PROCESS', request };
        try {
          instance.postMessage(msg);
        } catch (err) {
          pendingProcess.delete(request.requestId);
          reject(err);
        }
      });
    });
  }

  async function processBatch(
    requests: CvProcessRequest[],
    onProgress?: (progress: CvBatchProgress) => void,
    batchOptions?: { signal?: AbortSignal },
  ): Promise<CvProcessResponse[]> {
    const results: CvProcessResponse[] = [];
    const total = requests.length;

    for (let i = 0; i < total; i += 1) {
      if (batchOptions?.signal?.aborted) {
        throw new Error('Batchverwerking geannuleerd.');
      }
      if (terminated) {
        throw new Error('CV worker is beëindigd.');
      }

      const req = requests[i];
      const res = await processCapture(req);
      results.push(res);

      onProgress?.({
        completed: i + 1,
        total,
        currentRequestId: req.requestId,
        currentRawCaptureId: req.rawCapture.id,
      });
    }

    return results;
  }

  function terminate(): void {
    if (terminated) {
      return;
    }
    terminated = true;
    initialized = false;
    initPromise = null;

    const err = new Error('CV worker is beëindigd.');
    rejectAllPending(err);

    if (worker) {
      try {
        worker.terminate();
      } finally {
        worker.onmessage = null;
        worker.onerror = null;
        worker = null;
      }
    }
  }

  return {
    init,
    processCapture,
    processBatch,
    terminate,
  };
}

export const cvClient: CvClient = createCvClient();
