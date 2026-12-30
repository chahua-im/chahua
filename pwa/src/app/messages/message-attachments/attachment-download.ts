import { computed, DestroyRef, effect, inject, linkedSignal, Pipe, Service, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { isPlatform } from '@ionic/angular';
import { CHAHUA_BASE_URL } from '../../../generated/endpoints/chahua.base-url';
import { decodeId, type SnowflakeID } from '../../api/snowflake-id';
import { SessionStore } from '../../session/session-store';
import { mediaKind, MediaKind } from './media-kind';
import { type AttachmentProgress, attachmentProgress, readAttachment } from './read-attachment';

const MAX_CONCURRENT_DOWNLOADS = 2;

function isInstalledIOS() {
  return isPlatform('ios') && isPlatform('pwa');
}

export function injectIOSDownloads() {
  return isInstalledIOS() ? inject(AttachmentDownloads) : undefined;
}

@Pipe({ name: 'attachmentDownloadUrl' })
export class AttachmentDownloadUrl {
  private readonly base = inject(CHAHUA_BASE_URL);

  transform({ id, url }: { id?: SnowflakeID; url: string }) {
    // Avatars and local previews have no stored attachment to redirect to.
    if (isInstalledIOS() || id == null || url.startsWith('blob:')) return url;
    return `${this.base}/attachments/${decodeId(id)}/download?url=${encodeURIComponent(url)}`;
  }
}

export interface DownloadOrigin {
  chatId?: SnowflakeID;
  messageId?: SnowflakeID;
  sender?: string;
  createdAt: string;
}

interface DownloadSource {
  url: string;
  fileName?: string;
  size?: number;
  kind: MediaKind | string;
  previewKind?: MediaKind;
}

class DownloadTask {
  readonly request = new AbortController();
  readonly origin;
  readonly visible = signal(false);
  readonly queued = signal(false);
  readonly progress = signal<AttachmentProgress>({ received: 0 });
  readonly file = signal<File | undefined>(undefined);
  readonly failed = signal(false);
  readonly saveFailed = signal(false);
  readonly pending = computed(() => !this.failed() && !this.file());

  constructor(
    readonly uid: number,
    readonly source: DownloadSource,
    readonly fileName: string,
    readonly kind: MediaKind,
    origin?: DownloadOrigin,
  ) {
    this.origin = signal(origin);
  }
}

function browserDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  link.click();
}

@Service()
export class AttachmentDownloads {
  private readonly user = inject(SessionStore).user;
  private readonly uid = computed(() => this.user()?.uid);
  private readonly router = inject(Router);
  private readonly jobs = signal<DownloadTask[]>([]);
  private readonly waiting = new Map<DownloadTask, () => void>();
  readonly completedBytes = linkedSignal(() => {
    this.uid();
    return 0;
  });
  readonly tasks = computed(() => this.jobs().filter((task) => task.visible()));
  private readonly pending = computed(() => {
    const byUrl = new Map<string, DownloadTask>();
    for (const task of this.jobs()) {
      if (task.pending()) byUrl.set(task.source.url, task);
    }
    return byUrl;
  });
  readonly collapsed = signal(false);
  readonly attention = signal<DownloadTask | undefined>(undefined);
  readonly sharing = signal<DownloadTask | undefined>(undefined);
  readonly notice = signal<string | undefined>(undefined);

  constructor() {
    effect(() => {
      const uid = this.uid();
      for (const task of untracked(this.jobs)) {
        if (uid !== task.uid) this.cancel(task);
      }
      this.notice.set(undefined);
    });
    inject(DestroyRef).onDestroy(() => this.jobs().forEach((task) => this.cancel(task)));
  }

  // Forwarded copies share the transfer URL, but only the source message shows the animation.
  isPending(url: string, messageId?: SnowflakeID) {
    const task = this.pending().get(url);
    return !!task && task.origin()?.messageId === messageId;
  }

  start(event: MouseEvent, source: DownloadSource, origin?: DownloadOrigin, stillCurrent?: () => boolean) {
    const kind = source.previewKind ?? (typeof source.kind === 'string' ? mediaKind(source.kind) : source.kind);
    // Avatars lack a file name.
    if (!source.fileName && kind !== MediaKind.Video) return;
    event.preventDefault();
    const uid = this.uid();
    if (uid == null) return;
    const existing = this.jobs().find((task) => task.uid === uid && task.source.url === source.url);
    if (existing) {
      if (existing.visible()) this.focus(existing);
      if (existing.failed()) {
        existing.origin.set(origin);
        return this.retry(existing, stillCurrent);
      }
      if (existing.file()) return this.save(existing);
      return;
    }

    // Never navigate an installed iOS web app to a video URL, even if sharing is unavailable.
    if (kind === MediaKind.Video && (!navigator.share || !navigator.canShare)) {
      this.notice.set('messages.media.saveInSafari');
      return;
    }
    const task = new DownloadTask(uid, source, source.fileName || 'video', kind, origin);
    this.jobs.update((tasks) => [...tasks, task]);
    return this.transfer(task, stillCurrent);
  }

  retry(task: DownloadTask, stillCurrent?: () => boolean) {
    if (!task.failed() || !this.active(task)) return;
    task.failed.set(false);
    return this.transfer(task, stillCurrent);
  }

  private focus(task: DownloadTask) {
    this.collapsed.set(false);
    this.attention.set(task);
  }

  private reveal(task: DownloadTask) {
    if (!this.active(task)) return;
    const visible = this.tasks();
    // Expose save and retry immediately. Only auto-collapse the first pair of active transfers.
    if (!task.pending()) this.focus(task);
    else if (!task.visible() && visible.length === 1 && visible[0].pending()) this.collapsed.set(true);
    task.visible.set(true);
  }

  private async transfer(task: DownloadTask, stillCurrent?: () => boolean) {
    const { source } = task;
    task.progress.set(attachmentProgress(0, source.size));
    const navigation = this.router.lastSuccessfulNavigation()?.id;
    // A later tap or key press can renew userActivation after the original gesture expires.
    const gesture = new AbortController();
    const interrupt = () => gesture.abort();
    document.addEventListener('pointerdown', interrupt, { capture: true, signal: gesture.signal });
    document.addEventListener('keydown', interrupt, { capture: true, signal: gesture.signal });
    document.addEventListener('visibilitychange', interrupt, { signal: gesture.signal });
    const delay = setTimeout(() => this.reveal(task), 2000);
    try {
      // Pending includes this task. Track the original tap and reveal delay even while waiting.
      if (this.pending().size > MAX_CONCURRENT_DOWNLOADS) {
        task.queued.set(true);
        await new Promise<void>((resume) => this.waiting.set(task, resume));
        if (!this.active(task)) return;
        task.queued.set(false);
      }
      const response = await fetch(source.url, { credentials: 'omit', signal: task.request.signal });
      if (!response.ok) throw new Error('Attachment unavailable');
      const blob = await readAttachment(response, source.size, task.progress.set);
      if (!this.active(task)) return;
      const file = new File([blob], task.fileName, { type: blob.type });
      if (!navigator.share || !navigator.canShare?.({ files: [file] })) {
        if (task.kind === MediaKind.Video) this.notice.set('messages.media.saveInSafari');
        else browserDownload(blob, task.fileName);
        this.remove(task, blob.size);
        return;
      }
      task.file.set(file);
      this.finishTransfer(blob.size);
      if (
        !gesture.signal.aborted &&
        !document.hidden &&
        this.router.lastSuccessfulNavigation()?.id === navigation &&
        (!stillCurrent || stillCurrent()) &&
        navigator.userActivation?.isActive !== false
      ) {
        await this.save(task, true);
      }
      this.reveal(task);
    } catch {
      if (!this.active(task)) return;
      task.failed.set(true);
      this.finishTransfer();
      this.reveal(task);
    } finally {
      clearTimeout(delay);
      gesture.abort();
    }
  }

  async save(task: DownloadTask, automatic = false) {
    const file = task.file();
    if (!file || !this.active(task) || this.sharing()) return;
    this.sharing.set(task);
    task.saveFailed.set(false);
    try {
      await navigator.share({ files: [file] });
    } catch (error) {
      if (!this.active(task)) return;
      // WebKit may reject an expired gesture even after the activation check. Keep the file for a fresh tap.
      if (automatic && error instanceof DOMException && error.name === 'NotAllowedError') return;
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        task.saveFailed.set(true);
        this.reveal(task);
        return;
      }
    } finally {
      if (this.sharing() === task) this.sharing.set(undefined);
    }
    this.cancel(task);
  }

  cancel(task: DownloadTask) {
    this.remove(task);
  }

  // Only transfers belong to the batch. Saving or retrying a share does not transfer bytes again.
  private finishTransfer(bytes = 0) {
    const pending = this.pending().size;
    if (!pending) this.completedBytes.set(0);
    else if (bytes) this.completedBytes.update((completed) => completed + bytes);

    // Removing the oldest waiter reserves its slot before the async transfer resumes.
    if (this.waiting.size && pending - this.waiting.size < MAX_CONCURRENT_DOWNLOADS) {
      const [next, resume] = this.waiting.entries().next().value!;
      this.waiting.delete(next);
      resume();
    }
  }

  private remove(task: DownloadTask, bytes = 0) {
    task.request.abort();
    this.waiting.get(task)?.();
    this.waiting.delete(task);
    task.file.set(undefined);
    this.jobs.update((tasks) => tasks.filter((item) => item !== task));
    this.finishTransfer(bytes);
    if (this.attention() === task) this.attention.set(undefined);
    if (task.visible() && this.tasks().length < 2) this.collapsed.set(false);
    if (this.sharing() === task) this.sharing.set(undefined);
  }

  private active(task: DownloadTask) {
    return !task.request.signal.aborted && task.uid === this.uid();
  }
}
