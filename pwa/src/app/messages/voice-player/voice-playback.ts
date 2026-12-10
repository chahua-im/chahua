import { DestroyRef, inject, Injector, Service, signal, type Signal, type WritableSignal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AttachmentState,
  ServerWsMessageType,
  type AttachmentResponse,
  type ListMessagesResponse,
} from '../../../generated/models';
import { Connection } from '../../api/connection';
import type { SnowflakeID } from '../../api/snowflake-id';
import { ChatChangeKind, ChatStore } from '../../chats/chat-store';
import { recalledMessageIds } from '../message-change';
import { MessageSync } from '../message-sync';

export interface VoiceDock {
  messageId: SnowflakeID;
  chatId: SnowflakeID;
  threadId?: SnowflakeID;
  attachmentId?: SnowflakeID;
  label: string;
  createdAt: string;
}

/** Controls for docked audio, whether its message player is mounted or the service owns it. */
export interface ActiveVoice {
  readonly dock: Signal<VoiceDock | undefined>;
  readonly playing: Signal<boolean>;
  readonly loading: Signal<boolean>;
  readonly failed: Signal<boolean>;
  readonly elapsed: Signal<number>;
  readonly duration: Signal<number>;
  toggle(): void;
  dismiss(): void;
}

interface Adoption {
  src: string;
  dock: VoiceDock;
  audio: HTMLAudioElement;
  peaks: number[][] | undefined;
  duration: WritableSignal<number>;
  elapsed: WritableSignal<number>;
  playing: WritableSignal<boolean>;
  loading: WritableSignal<boolean>;
  failed: WritableSignal<boolean>;
  cleanup: () => void;
}

/** Single owner of audio playback, so docked audio survives switching conversations. */
@Service()
export class VoicePlayback {
  readonly active = signal<ActiveVoice | undefined>(undefined);
  /** Playback speed shared by every voice, like Telegram's. */
  readonly rate = signal(1);
  private adopted?: Adoption;
  private current?: HTMLAudioElement;
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  private watchingAvailability = false;

  private watchAvailability() {
    this.watchingAvailability = true;
    this.injector
      .get(Connection)
      .changes$.pipe(takeUntilDestroyed(this.destroy))
      .subscribe((change) => {
        const voice = this.active();
        if (!voice) return;
        const dock = voice.dock();
        if (!dock || dock.chatId !== change.payload.chatId) return;
        if (recalledMessageIds(change)?.includes(dock.messageId)) voice.dismiss();
        else if (change.type === ServerWsMessageType.messageUpdated) {
          const { chatId, id, attachments } = change.payload;
          this.reconcileFile(chatId, id, attachments);
        }
      });
    this.injector
      .get(ChatStore)
      .changes$.pipe(takeUntilDestroyed(this.destroy))
      .subscribe(({ kind, chatId, threadId }) => {
        if (kind !== ChatChangeKind.Removed && kind !== ChatChangeKind.MessagePurge) return;
        const voice = this.active();
        const dock = voice?.dock();
        if (dock?.chatId === chatId && (threadId == null || dock.threadId === threadId)) voice?.dismiss();
      });
    this.injector
      .get(MessageSync)
      .accountResets$.pipe(takeUntilDestroyed(this.destroy))
      .subscribe(() => {
        this.active()?.dismiss();
        this.current?.pause();
      });
  }

  reconcileFile(
    chatId: SnowflakeID,
    messageId: SnowflakeID,
    attachments: readonly Partial<Pick<AttachmentResponse, 'id' | 'state'>>[],
  ) {
    const voice = this.active();
    if (!voice) return;
    const dock = voice.dock();
    if (dock?.attachmentId == null || dock.chatId !== chatId || dock.messageId !== messageId) return;
    const attachment = attachments.find(({ id }) => id === dock.attachmentId);
    if (!attachment || attachment.state === AttachmentState.unavailable) voice.dismiss();
  }

  reconcileFileWindow(
    { chatId, threadId }: Pick<VoiceDock, 'chatId' | 'threadId'>,
    { messages, olderCursor, newerCursor }: Pick<ListMessagesResponse, 'messages' | 'olderCursor' | 'newerCursor'>,
    { checkMissing = false } = {},
  ) {
    const voice = this.active();
    const dock = voice?.dock();
    if (!voice || dock?.attachmentId == null || dock.chatId !== chatId) return;
    const message = messages.find(({ id }) => id === dock.messageId);
    if (message) {
      this.reconcileFile(chatId, message.id, message.isDeleted ? [] : message.attachments);
    } else if (
      checkMissing &&
      dock.threadId === threadId &&
      (olderCursor == null || dock.messageId >= olderCursor) &&
      (newerCursor == null || dock.messageId <= newerCursor)
    ) {
      voice.dismiss();
    }
  }

  /** Cycles the shared playback speed and applies it to the playing audio. */
  speed() {
    const next = this.rate() === 2 ? 1 : this.rate() + 0.5;
    this.rate.set(next);
    if (this.current) this.current.playbackRate = next;
  }

  /** Makes `audio` the one playing audio: anything else, including an adopted voice, is paused. */
  claim(audio: HTMLAudioElement) {
    if (this.adopted && this.adopted.audio !== audio) this.release();
    if (this.current !== audio) this.current?.pause();
    this.current = audio;
  }

  releaseClaim(audio: HTMLAudioElement) {
    if (this.current === audio) this.current = undefined;
  }

  /** Deliberate pause for a covered conversation; switching conversations does not call this. */
  pause() {
    this.current?.pause();
  }

  isActive(voice: ActiveVoice) {
    return this.active() === voice;
  }

  activate(voice: ActiveVoice) {
    if (!this.watchingAvailability) this.watchAvailability();
    this.active.set(voice);
  }

  deactivate(voice: ActiveVoice) {
    if (this.active() === voice) this.active.set(undefined);
  }

  /**
   * Keeps docked audio playing after its player is destroyed: the element and its state move
   * into the service until a player for the same message takes them back.
   */
  adopt(voice: {
    src: string;
    dock: VoiceDock;
    audio: HTMLAudioElement;
    peaks?: number[][];
    duration: number;
    elapsed: number;
    playing: boolean;
    loading: boolean;
    failed: boolean;
  }) {
    this.release();
    const { audio } = voice;
    const playing = signal(voice.playing && this.current === audio);
    const loading = signal(voice.loading && this.current === audio);
    const failed = signal(voice.failed);
    const elapsed = signal(voice.elapsed);
    const duration = signal(voice.duration);
    const on = (type: string, listener: () => void) => audio.addEventListener(type, listener);
    const off = (type: string, listener: () => void) => audio.removeEventListener(type, listener);
    const listeners: [string, () => void][] = [
      ['playing', () => (playing.set(true), loading.set(false))],
      ['pause', () => (playing.set(false), loading.set(false))],
      ['ended', () => (playing.set(false), this.release())],
      ['waiting', () => loading.set(!audio.paused)],
      ['timeupdate', () => elapsed.set(audio.currentTime)],
      [
        'durationchange',
        () => {
          if (Number.isFinite(audio.duration)) duration.set(audio.duration);
        },
      ],
      [
        'error',
        () => {
          failed.set(true);
          loading.set(false);
          playing.set(false);
        },
      ],
    ];
    for (const [type, listener] of listeners) on(type, listener);
    this.adopted = {
      src: voice.src,
      dock: voice.dock,
      audio,
      peaks: voice.peaks,
      duration,
      elapsed,
      playing,
      loading,
      failed,
      cleanup: () => {
        for (const [type, listener] of listeners) off(type, listener);
      },
    };
    this.active.set({
      dock: signal(voice.dock),
      playing,
      loading,
      failed,
      elapsed,
      duration,
      toggle: () => {
        if (playing() || loading()) {
          audio.pause();
          loading.set(false);
          return;
        }
        this.claim(audio);
        if (failed()) {
          failed.set(false);
          audio.load();
        }
        audio.playbackRate = this.rate();
        loading.set(true);
        void audio.play().catch((error) => {
          loading.set(false);
          if (error?.name !== 'AbortError') failed.set(true);
        });
      },
      dismiss: () => this.release(),
    });
  }

  /** Hands adopted audio back to the player for the same message attachment. */
  take(src: string, dock: VoiceDock | undefined) {
    const held = this.adopted;
    if (
      !held ||
      !dock ||
      held.src !== src ||
      held.dock.messageId !== dock.messageId ||
      held.dock.chatId !== dock.chatId ||
      held.dock.attachmentId !== dock.attachmentId
    )
      return undefined;
    const { audio, peaks, duration, elapsed, playing, loading, failed, cleanup } = held;
    const taken = {
      audio,
      peaks,
      duration: duration(),
      elapsed: elapsed(),
      playing: playing(),
      loading: loading(),
      failed: failed(),
    };
    this.adopted = undefined;
    cleanup();
    this.active.set(undefined);
    return taken;
  }

  private release() {
    if (!this.adopted) return;
    const { audio, cleanup } = this.adopted;
    this.adopted = undefined;
    audio.pause();
    cleanup();
    this.releaseClaim(audio);
    this.active.set(undefined);
    audio.removeAttribute('src');
    audio.load();
  }
}
