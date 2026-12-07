import type { PointerAction } from '../types/scanner';

export interface AudioParamLike {
  value: number;
  setValueAtTime: (value: number, startTime: number) => void;
  exponentialRampToValueAtTime: (value: number, endTime: number) => void;
}

export interface OscillatorNodeLike {
  type: OscillatorType;
  frequency: AudioParamLike;
  connect: (destination: unknown) => void;
  start: (when?: number) => void;
  stop: (when?: number) => void;
}

export interface GainNodeLike {
  gain: AudioParamLike;
  connect: (destination: unknown) => void;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: AudioContextState | string;
  readonly destination: unknown;
  createOscillator: () => OscillatorNodeLike;
  createGain: () => GainNodeLike;
  resume: () => Promise<void>;
  close: () => Promise<void>;
}

export type KeyEventTargetLike = Pick<
  EventTarget,
  'addEventListener' | 'removeEventListener'
>;

export interface PointerListenerOptions {
  onScan: (event: KeyboardEvent) => void;
  onDivider: (event: KeyboardEvent) => void;
  onAction?: (action: PointerAction, event: KeyboardEvent) => void;
  target?: KeyEventTargetLike;
  enabled?: boolean;
  soundEnabled?: boolean;
  autoPlayDividerTone?: boolean;
  ignoreRepeat?: boolean;
  createAudioContext?: () => AudioContextLike | null;
}

export const SCAN_KEYS: ReadonlySet<string> = new Set([
  'PageDown',
  'ArrowRight',
  ' ',
  'Space',
  'Spacebar',
  'Enter',
]);

export const DIVIDER_KEYS: ReadonlySet<string> = new Set([
  'PageUp',
  'ArrowLeft',
  'b',
  'B',
  '.',
]);

const EDITABLE_TAGS: ReadonlySet<string> = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
]);

export function resolvePointerAction(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'metaKey'>,
): PointerAction | null {
  if (event.ctrlKey || event.altKey || event.metaKey) {
    return null;
  }

  if (
    SCAN_KEYS.has(event.key) ||
    (event.code === 'Space' &&
      (event.key === ' ' || event.key === 'Space' || event.key === 'Spacebar' || event.key === ''))
  ) {
    return 'SCAN';
  }

  if (DIVIDER_KEYS.has(event.key)) {
    return 'DIVIDER';
  }

  return null;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }

  const el = target as Partial<HTMLElement> & {
    parentElement?: HTMLElement | null;
    parentNode?: Node | null;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };

  if (typeof el.tagName === 'string' && EDITABLE_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }

  if (el.isContentEditable === true) {
    return true;
  }

  if (typeof el.closest === 'function') {
    try {
      if (el.closest('input, textarea, select') !== null) {
        return true;
      }

      const nearestContentEditable = el.closest('[contenteditable]');
      if (nearestContentEditable !== null) {
        const attr = nearestContentEditable.getAttribute('contenteditable');
        if (attr !== null) {
          const normalized = attr.trim().toLowerCase();
          if (normalized === 'false') {
            return false;
          }
          if (
            normalized === '' ||
            normalized === 'true' ||
            normalized === 'plaintext-only'
          ) {
            return true;
          }
        }
      }
    } catch {
      // Fallback op handmatige parent-walk hieronder
    }
  }

  let cursor: (HTMLElement & { parentNode?: Node | null }) | null | undefined =
    target as HTMLElement & { parentNode?: Node | null };
  while (cursor && typeof cursor === 'object') {
    if (
      typeof cursor.tagName === 'string' &&
      EDITABLE_TAGS.has(cursor.tagName.toUpperCase())
    ) {
      return true;
    }
    if (cursor.isContentEditable === true) {
      return true;
    }
    const attr =
      typeof cursor.getAttribute === 'function'
        ? cursor.getAttribute('contenteditable')
        : null;
    if (attr !== null) {
      const normalized = attr.trim().toLowerCase();
      if (normalized === 'false') {
        return false;
      }
      if (
        normalized === '' ||
        normalized === 'true' ||
        normalized === 'plaintext-only'
      ) {
        return true;
      }
    }
    cursor =
      cursor.parentElement ??
      ((cursor.parentNode as HTMLElement | null | undefined) ?? null);
  }

  return false;
}

type AudioContextCtor = new () => AudioContextLike;

function createDefaultAudioContext(): AudioContextLike | null {
  const globalAudio = globalThis as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const Ctor = globalAudio.AudioContext ?? globalAudio.webkitAudioContext;
  if (typeof Ctor !== 'function') {
    return null;
  }
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

export class PointerListener {
  private readonly options: PointerListenerOptions;
  private readonly target: KeyEventTargetLike | null;
  private readonly ignoreRepeat: boolean;
  private enabled: boolean;
  private soundEnabled: boolean;
  private destroyed = false;
  private audioContext: AudioContextLike | null = null;
  private audioUnavailable = false;

  constructor(options: PointerListenerOptions) {
    this.options = options;
    this.enabled = options.enabled ?? true;
    this.soundEnabled = options.soundEnabled ?? true;
    this.ignoreRepeat = options.ignoreRepeat ?? true;
    this.target =
      options.target ??
      (typeof window !== 'undefined'
        ? window
        : typeof document !== 'undefined'
          ? document
          : null);

    this.target?.addEventListener('keydown', this.handleKeyDown as EventListener);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setSoundEnabled(soundEnabled: boolean): void {
    this.soundEnabled = soundEnabled;
  }

  isSoundEnabled(): boolean {
    return this.soundEnabled;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  private ensureAudioContext(): AudioContextLike | null {
    if (this.destroyed || this.audioUnavailable) {
      return null;
    }
    if (!this.audioContext) {
      try {
        const created = this.options.createAudioContext
          ? this.options.createAudioContext()
          : createDefaultAudioContext();
        if (!created) {
          this.audioUnavailable = true;
          return null;
        }
        this.audioContext = created;
      } catch {
        this.audioUnavailable = true;
        return null;
      }
    }

    if (
      this.audioContext.state === 'suspended' &&
      typeof this.audioContext.resume === 'function'
    ) {
      try {
        void this.audioContext.resume().catch(() => undefined);
      } catch {
        // Negeer autoplay/resume-fout
      }
    }

    return this.audioContext;
  }

  private scheduleTone(
    ctx: AudioContextLike,
    frequencyHz: number,
    startOffsetSec: number,
    durationSec: number,
    peakGain: number,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const t0 = ctx.currentTime + startOffsetSec;
    const tEnd = t0 + durationSec;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(frequencyHz, t0);

    gain.gain.setValueAtTime(peakGain, t0);
    gain.gain.exponentialRampToValueAtTime(0.001, tEnd);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(t0);
    osc.stop(tEnd);
  }

  playConfirmationTone(action: PointerAction): void {
    if (!this.soundEnabled || this.destroyed) {
      return;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx) {
      return;
    }

    try {
      if (action === 'SCAN') {
        // Korte hoge tik bij directe scan
        this.scheduleTone(ctx, 1320, 0, 0.065, 0.16);
      } else {
        // Dubbele lage toon bij nieuwe partij / handmatige scheiding
        this.scheduleTone(ctx, 340, 0, 0.07, 0.18);
        this.scheduleTone(ctx, 280, 0.115, 0.08, 0.18);
      }
    } catch {
      // Geluidsfout mag scannen nooit blokkeren
    }
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.enabled || this.destroyed || event.defaultPrevented) {
      return;
    }

    if (isEditableEventTarget(event.target)) {
      return;
    }

    const action = resolvePointerAction(event);
    if (!action) {
      return;
    }

    event.preventDefault();

    if (this.ignoreRepeat && event.repeat) {
      return;
    }

    const shouldPlayTone =
      action === 'SCAN' || this.options.autoPlayDividerTone !== false;
    if (this.soundEnabled && shouldPlayTone) {
      this.playConfirmationTone(action);
    }

    this.options.onAction?.(action, event);
    if (action === 'SCAN') {
      this.options.onScan(event);
    } else {
      this.options.onDivider(event);
    }
  };

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    this.target?.removeEventListener(
      'keydown',
      this.handleKeyDown as EventListener,
    );

    const ctx = this.audioContext;
    this.audioContext = null;
    if (
      ctx &&
      ctx.state !== 'closed' &&
      typeof ctx.close === 'function'
    ) {
      try {
        void ctx.close().catch(() => undefined);
      } catch {
        // Negeer close-fout bij opruimen
      }
    }
  }

  dispose(): void {
    this.destroy();
  }
}

export function createPointerListener(
  options: PointerListenerOptions,
): PointerListener {
  return new PointerListener(options);
}
