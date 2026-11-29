import type { ForwardPlaceholder } from '../../generated/rpc-models';

const labels: Record<ForwardPlaceholder, string> = {
  pendingAudio: 'messages.placeholder.pendingAudio',
  nestedForward: 'messages.preview.forwarded',
  groupInvite: 'messages.placeholder.groupInvite',
};

export function placeholderLabel(reason: string | undefined): string {
  return (
    (reason !== undefined && Object.hasOwn(labels, reason) ? labels[reason as ForwardPlaceholder] : undefined) ??
    'messages.placeholder.unavailable'
  );
}
