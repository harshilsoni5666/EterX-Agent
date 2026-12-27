import { isCancelled, onProjectCancelled } from './roles/sub_agent';

export class ToolCancelledError extends Error {
  constructor(chatId?: string) {
    super(chatId ? `Tool execution cancelled for ${chatId}` : 'Tool execution cancelled');
    this.name = 'ToolCancelledError';
  }
}

export function isToolCancellationError(error: any): boolean {
  return error instanceof ToolCancelledError ||
    error?.name === 'AbortError' ||
    error?.name === 'ToolCancelledError' ||
    error?.message === 'CANCELLED_BY_USER' ||
    /tool execution cancelled|aborted/i.test(String(error?.message || ''));
}

/** Listen for both direct aborts and project-wide Stop, including emergency Stop. */
export function observeRunCancellation(context: any, onCancel: () => void): () => void {
  const projectId = String(context?.projectId || context?.chatId || '');
  const signal = context?.abortSignal as AbortSignal | undefined;
  let disposed = false;
  let unsubscribe = () => {};
  const dispose = () => {
    disposed = true;
    signal?.removeEventListener('abort', cancel);
    unsubscribe();
  };
  const cancel = () => {
    if (disposed) return;
    dispose();
    onCancel();
  };
  if (signal?.aborted) cancel();
  else {
    signal?.addEventListener('abort', cancel, { once: true });
    unsubscribe = onProjectCancelled(projectId, cancel);
  }
  return dispose;
}

/**
 * A provider attempt has one connection and then one outstanding iterator
 * read at a time. Keep a single stop listener for that whole lifetime, even
 * if the provider takes time to acknowledge the abort.
 */
export function createRunWaiter(context: any) {
  const controller = new AbortController();
  let rejectPending: ((reason: Error) => void) | undefined;
  const dispose = observeRunCancellation(context, () => {
    const error = new Error('CANCELLED_BY_USER');
    rejectPending?.(error);
    controller.abort(error);
  });
  async function wait<T>(start: () => Promise<T>): Promise<T> {
    if (controller.signal.aborted) throw new Error('CANCELLED_BY_USER');
    try {
      return await new Promise<T>((resolve, reject) => {
        rejectPending = reject;
        start().then(resolve, reject);
      });
    } finally {
      rejectPending = undefined;
    }
  }
  return { controller, wait, dispose };
}

export function waitForRunDelay(context: any, delayMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      dispose();
      resolve();
    }, delayMs);
    const dispose = observeRunCancellation(context, () => {
      clearTimeout(timer);
      reject(new Error('CANCELLED_BY_USER'));
    });
  });
}

export function createToolExecutionContext(baseContext: any = {}, onTrace?: (trace: any) => void): {
  context: any;
  signal: AbortSignal;
  throwIfCancelled: () => void;
  dispose: () => void;
} {
  const chatId = String(baseContext?.projectId || baseContext?.chatId || '');
  const controller = new AbortController();

  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort(new ToolCancelledError(chatId));
    }
  };

  const throwIfCancelled = () => {
    if (controller.signal.aborted || isCancelled(chatId)) {
      abort();
      throw new ToolCancelledError(chatId);
    }
  };

  const dispose = observeRunCancellation(baseContext, abort);

  return {
    context: {
      ...baseContext,
      _onTrace: onTrace || baseContext?._onTrace,
      runAbortSignal: baseContext?.runAbortSignal || baseContext?.abortSignal || baseContext?.signal,
      runIsCancelled: baseContext?.runIsCancelled || (() => isCancelled(chatId)),
      abortSignal: controller.signal,
      signal: controller.signal,
      isCancelled: () => controller.signal.aborted || isCancelled(chatId),
    },
    signal: controller.signal,
    throwIfCancelled,
    dispose,
  };
}
