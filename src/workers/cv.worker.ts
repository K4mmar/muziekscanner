import cvModule from '@techstark/opencv-js';
import {
  processRawCapture,
  resolveOpenCvModule,
  setDefaultOpenCv,
  type OpenCvNamespace,
} from '../cv/cvPipeline';
import type { CvProcessRequest, CvProcessResponse } from '../types/scanner';

export type CvWorkerInboundMessage =
  | { type: 'INIT'; requestId?: string }
  | { type: 'PROCESS'; request: CvProcessRequest };

export type CvWorkerOutboundMessage =
  | { type: 'READY'; requestId?: string }
  | { type: 'INIT_ERROR'; requestId?: string; error: string }
  | { type: 'RESULT'; response: CvProcessResponse };

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

let processingQueue: Promise<void> = Promise.resolve();
let workerCvPromise: Promise<OpenCvNamespace> | null = null;

function ensureWorkerOpenCv(): Promise<OpenCvNamespace> {
  if (!workerCvPromise) {
    workerCvPromise = resolveOpenCvModule(cvModule)
      .then((cv) => {
        setDefaultOpenCv(cv);
        return cv;
      })
      .catch((err) => {
        workerCvPromise = null;
        throw err;
      });
  }
  return workerCvPromise;
}

function enqueueTask(task: () => Promise<void>): void {
  processingQueue = processingQueue.then(task, task);
}

async function handleMessage(message: CvWorkerInboundMessage): Promise<void> {
  if (message.type === 'INIT') {
    try {
      await ensureWorkerOpenCv();
      const readyMsg: CvWorkerOutboundMessage = {
        type: 'READY',
        requestId: message.requestId,
      };
      workerScope.postMessage(readyMsg);
    } catch (err) {
      const errorMsg: CvWorkerOutboundMessage = {
        type: 'INIT_ERROR',
        requestId: message.requestId,
        error:
          err instanceof Error
            ? err.message
            : 'OpenCV.js kon niet geïnitialiseerd worden.',
      };
      workerScope.postMessage(errorMsg);
    }
    return;
  }

  if (message.type === 'PROCESS') {
    try {
      const cv = await ensureWorkerOpenCv();
      const response = await processRawCapture(message.request, { cv });
      const resultMsg: CvWorkerOutboundMessage = {
        type: 'RESULT',
        response,
      };
      workerScope.postMessage(resultMsg);
    } catch (err) {
      const response: CvProcessResponse = {
        requestId: message.request.requestId,
        rawCaptureId: message.request.rawCapture.id,
        outputs: [],
        error:
          err instanceof Error
            ? err.message
            : 'OpenCV.js verwerking in worker mislukt.',
      };
      const resultMsg: CvWorkerOutboundMessage = {
        type: 'RESULT',
        response,
      };
      workerScope.postMessage(resultMsg);
    }
  }
}

workerScope.onmessage = (event: MessageEvent<CvWorkerInboundMessage>) => {
  const message = event.data;
  if (!message || typeof message !== 'object' || !('type' in message)) {
    return;
  }
  enqueueTask(() => handleMessage(message));
};
