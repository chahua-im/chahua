import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { Component, computed, effect, inject, input, Service, signal } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { IonCard, IonCardHeader, IonCardSubtitle, IonIcon, IonSpinner } from '@ionic/angular';
import { mailOutline, people } from 'ionicons/icons';
import { RpcApi } from '../../../generated/rpc-api';
import { defer, finalize, share, type Observable } from 'rxjs';
import type { InviteCardResponse } from '../../../generated/rpc-models';
import { inviteCode, inviteExpired, invitePreviewIssue, InvitePreviewIssue } from '../../chats/invite';

export interface InviteCardResult {
  preview?: InviteCardResponse;
  issue?: InvitePreviewIssue;
  loading?: boolean;
  failed?: boolean;
}

// Share overlapping lookups only. Reopening a card must recheck revocation.
@Service()
export class InviteCards {
  private readonly api = inject(RpcApi);
  private readonly pending = new Map<string, Observable<InviteCardResponse>>();

  get(code: string) {
    return defer(() => {
      let request = this.pending.get(code);
      if (!request) {
        request = this.api.invites.getCard({ inviteCode: code }).pipe(
          finalize(() => this.pending.delete(code)),
          share(),
        );
        this.pending.set(code, request);
      }
      return request;
    });
  }
}

@Component({
  selector: 'app-invite-card',
  imports: [ChatAvatar, IonCard, IonCardHeader, IonCardSubtitle, IonIcon, IonSpinner, TranslocoPipe],
  templateUrl: './invite-card.html',
  styleUrl: './invite-card.scss',
})
export class InviteCard {
  readonly code = input.required<string>();
  readonly result = input<InviteCardResult>();
  protected readonly defaultAvatarIcon = people;
  protected readonly invitationIcon = mailOutline;
  private readonly cards = inject(InviteCards);
  private readonly requested = signal<InviteCardResult>({ loading: true });
  readonly state = computed(() => this.result() ?? this.requested());
  protected readonly preview = computed(() => this.state().preview);
  protected readonly loading = computed(() => this.state().loading);
  protected readonly failed = computed(() => this.state().failed);
  protected readonly issue = computed(() => this.state().issue);
  protected readonly expired = inviteExpired;
  constructor() {
    effect((onCleanup) => {
      if (this.result()) return;
      const code = inviteCode(this.code());
      this.requested.set({ loading: true });
      const subscription = this.cards.get(code).subscribe({
        next: (preview) => this.requested.set({ preview }),
        error: (error: unknown) => {
          const previewIssue = invitePreviewIssue(error);
          const issue =
            previewIssue === InvitePreviewIssue.Invalid
              ? InvitePreviewIssue.Missing
              : previewIssue === InvitePreviewIssue.Restricted
                ? undefined
                : previewIssue;
          this.requested.set({ issue, failed: issue == null });
        },
      });
      onCleanup(() => subscription.unsubscribe());
    });
  }
}
