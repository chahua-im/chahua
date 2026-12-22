import type { ElementRef, Signal } from '@angular/core';
import type { IonContent, IonToast } from '@ionic/angular';
import type { ChatMute } from '../../chats/chat-mute/chat-mute';
import type { DraftLinkPreviews } from '../../messages/draft-link-previews';
import type { MessageComposer } from '../../messages/message-composer/message-composer';
import type { Message, MessageContent } from '../../messages/message/message';

export interface ConversationView {
  readonly toolbar: Signal<ElementRef<HTMLElement> | undefined>;
  readonly groupActions: Signal<ElementRef<HTMLElement> | undefined>;
  readonly toolbarActions: Signal<ElementRef<HTMLElement> | undefined>;
  readonly titleText: Signal<ElementRef<HTMLElement> | undefined>;
  readonly muteMenu: Signal<ChatMute>;
  readonly muteError: Signal<IonToast>;
  readonly composerFooter: Signal<ElementRef<HTMLElement>>;
  readonly content: Signal<IonContent | undefined>;
  readonly contentElement: Signal<ElementRef<HTMLElement> | undefined>;
  readonly messageContent: Signal<ElementRef<HTMLElement>>;
  readonly composer: Signal<MessageComposer | undefined>;
  readonly unreadSeparator: Signal<ElementRef<HTMLElement> | undefined>;
  readonly messages: Signal<readonly Message<MessageContent>[]>;
  readonly messageElements: Signal<readonly ElementRef<HTMLElement>[]>;
  readonly floatingDate: Signal<ElementRef<HTMLElement>>;
  readonly dateSeparators: Signal<readonly ElementRef<HTMLElement>[]>;
  readonly linkPreviewPanel: Signal<DraftLinkPreviews | undefined>;
  readonly forwardCovered: Signal<boolean>;
  readonly readingCovered: Signal<boolean>;
}
