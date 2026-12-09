import { ChatAvatar } from '../../chats/chat-avatar/chat-avatar';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';
import { IonCard, IonCardHeader, IonCardSubtitle, IonIcon, IonSpinner } from '@ionic/angular';
import { mailOutline, people } from 'ionicons/icons';
import { RpcApi } from '../../../generated/rpc-api';
import type { InvitePreviewResponse } from '../../../generated/models';
import { inviteCode, inviteExpired, invitePreviewIssue, InvitePreviewIssue } from '../../chats/invite';

export interface InviteCardResult {
  preview?: InvitePreviewResponse;
  issue?: InvitePreviewIssue;
  loading?: boolean;
  failed?: boolean;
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
  private readonly api = inject(RpcApi);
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
      const subscription = this.api.invites.getByCode({ inviteCode: code }).subscribe({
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
