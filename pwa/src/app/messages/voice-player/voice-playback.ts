import {
  computed,
  DestroyRef,
  Directive,
  effect,
  inject,
  Injector,
  input,
  Service,
  signal,
  untracked,
} from '@angular/core';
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

/** The same message can be mounted in the parent chat and the topic at once. */
export class AudioTrack {
  readonly media = signal<HTMLAudioElement | undefined>(undefined);
  readonly playing = signal(false);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly elapsed = signal(0);
  readonly duration = signal(0);
  readonly waveform = signal<number[][] | 'loading' | undefined>(undefined);
  readonly waveformFailed = signal(false);
  readonly dock = signal<VoiceDock | undefined>(undefined);
  views = 0;
  private listeners?: AbortController;

  constructor(
    private readonly playback: VoicePlayback,
    readonly src: string,
    readonly key?: string,
  ) {}

  prepare() {
    this.release();
    const audio = new Audio();
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    audio.preload = 'metadata';
    audio.addEventListener(
      'playing',
      () => {
        this.playing.set(true);
        this.loading.set(false);
      },
      { signal },
    );
    audio.addEventListener('pause', () => this.stopped(), { signal });
    audio.addEventListener(
      'ended',
      () => {
        this.stopped();
        this.playback.deactivate(this);
      },
      { signal },
    );
    audio.addEventListener('waiting', () => this.loading.set(true), { signal });
    audio.addEventListener('timeupdate', () => this.elapsed.set(audio.currentTime), { signal });
    audio.addEventListener(
      'durationchange',
      () => {
        if (Number.isFinite(audio.duration)) this.duration.set(audio.duration);
      },
      { signal },
    );
    audio.addEventListener(
      'error',
      () => {
        this.stopped();
        this.failed.set(true);
      },
      { signal },
    );
    audio.src = this.src;
    this.media.set(audio);
    this.failed.set(false);
    this.elapsed.set(0);
    this.duration.set(0);
    this.waveform.set(undefined);
    this.waveformFailed.set(false);
    return audio;
  }

  stopped() {
    this.playing.set(false);
    this.loading.set(false);
  }

  seek(seconds: number) {
    const audio = this.media();
    if (!audio || !this.duration() || this.failed()) return;
    audio.currentTime = Math.max(0, Math.min(seconds, this.duration()));
    this.elapsed.set(audio.currentTime);
  }

  toggle(options?: { useSharedRate: boolean }) {
    if (this.playing() || this.loading()) {
      this.media()?.pause();
      this.stopped();
      return;
    }
    const audio = this.failed() ? this.prepare() : (this.media() ?? this.prepare());
    this.playback.claim(audio, options);
    if (this.dock()) this.playback.activate(this);
    this.loading.set(true);
    // Keep play() in the gesture that initiated it.
    void audio.play().catch((error) => {
      if (this.media() !== audio) return;
      this.loading.set(false);
      if (error?.name !== 'AbortError') this.failed.set(true);
    });
  }

  dismiss() {
    if (this.views) this.media()?.pause();
    this.stopped();
    this.playback.deactivate(this);
  }

  release() {
    const audio = this.media();
    if (!audio) return;
    this.listeners?.abort();
    this.media.set(undefined);
    this.playback.releaseClaim(audio);
    audio.pause();
    audio.removeAttribute('src');
  }
}

/** Single owner of audio playback, so docked audio survives switching conversations. */
@Service()
export class VoicePlayback {
  readonly active = signal<AudioTrack | undefined>(undefined);
  /** Playback speed shared by every voice, like Telegram's. */
  readonly rate = signal(1);
  private readonly tracks = new Map<string, AudioTrack>();
  private current?: { audio: HTMLAudioElement; useSharedRate: boolean };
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
        this.current?.audio.pause();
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

  reconcileWindow(
    { chatId, threadId }: Pick<VoiceDock, 'chatId' | 'threadId'>,
    { messages, olderCursor, newerCursor }: Pick<ListMessagesResponse, 'messages' | 'olderCursor' | 'newerCursor'>,
    { checkMissing = false } = {},
  ) {
    const voice = this.active();
    const dock = voice?.dock();
    if (!voice || !dock || dock.chatId !== chatId) return;
    const message = messages.find(({ id }) => id === dock.messageId);
    if (message) {
      if (message.isDeleted) voice.dismiss();
      else this.reconcileFile(chatId, message.id, message.attachments);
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
    if (this.current?.useSharedRate) this.current.audio.playbackRate = next;
  }

  attach(src: string, dock: VoiceDock | undefined, previous?: AudioTrack) {
    const key = dock && `${dock.chatId}/${dock.messageId}/${dock.attachmentId ?? ''}/${src}`;
    if (previous) {
      if (previous.key === key && previous.src === src) {
        previous.dock.set(dock);
        return previous;
      }
      if (previous.views === 1) this.deactivate(previous);
      this.detach(previous);
    }
    const track = (key ? this.tracks.get(key) : undefined) ?? new AudioTrack(this, src, key);
    if (key) this.tracks.set(key, track);
    track.dock.set(dock);
    // Retry a failed decode only when a new view mounts, never in a loop.
    track.waveformFailed.set(false);
    track.views++;
    return track;
  }

  detach(track: AudioTrack) {
    track.views--;
    this.disposeUnused(track);
  }

  private disposeUnused(track: AudioTrack) {
    if (track.views || this.active() === track) return;
    if (track.key) this.tracks.delete(track.key);
    track.release();
  }

  claim(audio: HTMLAudioElement, { useSharedRate = true } = {}) {
    const previous = this.active();
    if (previous && !previous.views && previous.media() !== audio) this.deactivate(previous);
    if (this.current?.audio !== audio) this.pause();
    this.current = { audio, useSharedRate };
    audio.playbackRate = useSharedRate ? this.rate() : 1;
  }

  releaseClaim(audio: HTMLAudioElement) {
    if (this.current?.audio === audio) this.current = undefined;
  }

  pause() {
    // The browser may dispatch pause only after the page has been detached.
    this.current?.audio.pause();
    this.active()?.stopped();
  }

  activate(track: AudioTrack) {
    if (!this.watchingAvailability) this.watchAvailability();
    this.active.set(track);
  }

  deactivate(track: AudioTrack) {
    if (this.active() === track) this.active.set(undefined);
    this.disposeUnused(track);
  }
}

/** A preview without a dock always has its own local playback state. */
@Directive()
export abstract class AudioPlayer {
  readonly src = input.required<string>();
  readonly dock = input<VoiceDock>();
  protected readonly playback = inject(VoicePlayback);
  protected readonly track = signal<AudioTrack | undefined>(undefined);
  readonly playing = computed(() => this.track()?.playing() ?? false);
  readonly loading = computed(() => this.track()?.loading() ?? false);
  readonly failed = computed(() => this.track()?.failed() ?? false);
  readonly elapsed = computed(() => this.track()?.elapsed() ?? 0);
  readonly duration = computed(() => this.track()?.duration() ?? 0);

  constructor() {
    effect(() => {
      const src = this.src();
      const dock = this.dock();
      untracked(() => this.track.set(this.playback.attach(src, dock, this.track())));
    });
    inject(DestroyRef).onDestroy(() => {
      const track = this.track();
      if (track) this.playback.detach(track);
    });
  }

  toggle() {
    this.track()?.toggle();
  }

  dismiss() {
    this.track()?.dismiss();
  }
}
