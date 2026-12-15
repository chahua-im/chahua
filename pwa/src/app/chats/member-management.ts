import type { AlertController } from '@ionic/angular';
import type { TranslocoService } from '@jsverse/transloco';
import type { MemberResponse } from '../../generated/models';

export enum DeleteMessages {
  Last24Hours = 'last24h',
  All = 'all',
}

export async function confirmMemberRemoval(
  alerts: AlertController,
  transloco: TranslocoService,
  member: MemberResponse,
) {
  const alert = await alerts.create({
    cssClass: 'member-removal-confirmation',
    header: transloco.translate('chats.members.removeTitle', { name: member.username || member.uid }),
    inputs: [
      { type: 'radio', label: transloco.translate('chats.members.keepMessages'), checked: true },
      {
        type: 'radio',
        label: transloco.translate('chats.members.recallLast24Hours'),
        value: DeleteMessages.Last24Hours,
        cssClass: 'recall-option',
      },
      {
        type: 'radio',
        label: transloco.translate('chats.members.recallAll'),
        value: DeleteMessages.All,
        cssClass: 'recall-option',
      },
    ],
    buttons: [
      { text: transloco.translate('common.cancel'), role: 'cancel' },
      { text: transloco.translate('chats.members.remove'), role: 'confirm', cssClass: 'confirm-action' },
    ],
  });
  await alert.present();
  const result = await alert.onDidDismiss<{ values?: DeleteMessages }>();
  return result.role === 'confirm' ? { deleteMessages: result.data?.values } : undefined;
}
