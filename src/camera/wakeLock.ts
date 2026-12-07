export interface WakeLockSentinelLike {
  readonly released: boolean;
  readonly type?: WakeLockType;
  release(): Promise<void>;
  addEventListener?: (
    type: 'release',
    listener: EventListenerOrEventListenerObject,
  ) => void;
  removeEventListener?: (
    type: 'release',
    listener: EventListenerOrEventListenerObject,
  ) => void;
}

export interface WakeLockNavigatorLike {
  wakeLock?: {
    request(type: WakeLockType): Promise<WakeLockSentinelLike>;
  };
}

export interface WakeLockDocumentLike {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(
    type: 'visibilitychange',
    listener: EventListenerOrEventListenerObject,
  ): void;
  removeEventListener(
    type: 'visibilitychange',
    listener: EventListenerOrEventListenerObject,
  ): void;
}

export interface ScreenWakeLockManagerOptions {
  navigator?: WakeLockNavigatorLike;
  document?: WakeLockDocumentLike;
}

export class ScreenWakeLockManager {
  private sentinel: WakeLockSentinelLike | null = null;
  private wantLock = false;
  private listenerAttached = false;
  private requestEpoch = 0;
  private pendingRequest: {
    epoch: number;
    promise: Promise<boolean>;
  } | null = null;
  private readonly navOverride?: WakeLockNavigatorLike;
  private readonly docOverride?: WakeLockDocumentLike;

  constructor(options: ScreenWakeLockManagerOptions = {}) {
    this.navOverride = options.navigator;
    this.docOverride = options.document;
  }

  private getNavigator(): WakeLockNavigatorLike | undefined {
    if (this.navOverride) {
      return this.navOverride;
    }
    return typeof navigator !== 'undefined'
      ? (navigator as unknown as WakeLockNavigatorLike)
      : undefined;
  }

  private getDocument(): WakeLockDocumentLike | undefined {
    if (this.docOverride) {
      return this.docOverride;
    }
    return typeof document !== 'undefined'
      ? (document as unknown as WakeLockDocumentLike)
      : undefined;
  }

  isSupported(): boolean {
    const nav = this.getNavigator();
    return Boolean(nav?.wakeLock && typeof nav.wakeLock.request === 'function');
  }

  isActive(): boolean {
    return this.sentinel !== null && !this.sentinel.released;
  }

  async request(): Promise<boolean> {
    this.wantLock = true;
    this.attachVisibilityListener();

    if (!this.isSupported()) {
      return false;
    }
    if (this.isActive()) {
      return true;
    }

    return this.acquireSentinel();
  }

  private acquireSentinel(): Promise<boolean> {
    const activeEpoch = this.requestEpoch;
    if (this.pendingRequest && this.pendingRequest.epoch === activeEpoch) {
      return this.pendingRequest.promise;
    }

    const task = (async (): Promise<boolean> => {
      const nav = this.getNavigator();
      if (!nav?.wakeLock || typeof nav.wakeLock.request !== 'function') {
        return false;
      }

      let acquired: WakeLockSentinelLike;
      try {
        acquired = await nav.wakeLock.request('screen');
      } catch {
        return false;
      }

      // Race guard: release() kan aangeroepen zijn terwijl request('screen') nog liep
      if (!this.wantLock || this.requestEpoch !== activeEpoch) {
        try {
          if (!acquired.released) {
            await acquired.release();
          }
        } catch {
          // Negeer release-fout bij race cleanup
        }
        return false;
      }

      if (this.sentinel && this.sentinel !== acquired) {
        this.sentinel.removeEventListener?.(
          'release',
          this.handleSentinelRelease,
        );
      }

      this.sentinel = acquired;
      acquired.addEventListener?.('release', this.handleSentinelRelease);
      return !acquired.released;
    })().finally(() => {
      if (this.pendingRequest?.promise === task) {
        this.pendingRequest = null;
      }
    });

    this.pendingRequest = { epoch: activeEpoch, promise: task };
    return task;
  }

  private readonly handleSentinelRelease = (): void => {
    // Houd wantLock intact zodat bij terugkeer naar het tabblad automatisch opnieuw wordt vergrendeld
    this.sentinel = null;
  };

  private readonly handleVisibilityChange = (): void => {
    const doc = this.getDocument();
    if (
      this.wantLock &&
      doc?.visibilityState === 'visible' &&
      !this.isActive()
    ) {
      void this.acquireSentinel();
    }
  };

  private attachVisibilityListener(): void {
    if (this.listenerAttached) {
      return;
    }
    const doc = this.getDocument();
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', this.handleVisibilityChange);
      this.listenerAttached = true;
    }
  }

  private detachVisibilityListener(): void {
    if (!this.listenerAttached) {
      return;
    }
    const doc = this.getDocument();
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    this.listenerAttached = false;
  }

  async release(): Promise<void> {
    this.wantLock = false;
    this.requestEpoch += 1;
    this.pendingRequest = null;
    this.detachVisibilityListener();

    const current = this.sentinel;
    this.sentinel = null;

    if (current) {
      current.removeEventListener?.('release', this.handleSentinelRelease);
      if (!current.released) {
        try {
          await current.release();
        } catch {
          // Negeer fout bij vrijgeven van reeds verlopen WakeLockSentinel
        }
      }
    }
  }

  async dispose(): Promise<void> {
    return this.release();
  }
}
