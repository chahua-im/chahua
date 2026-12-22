import { PanelModalMotion } from '../../navigation/panel-motion';
import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { disabled, form, FormField, max, maxLength, min, pattern, required } from '@angular/forms/signals';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { ContentScrollbars } from '../../scrolling/content-scrollbars';
import { LocalDatePipe } from '../../i18n/local-date.pipe';
import {
  AlertController,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonModal,
  IonNote,
  IonPopover,
  IonToast,
  IonToggle,
  IonSearchbar,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTextarea,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { copyOutline, informationCircleOutline, linkOutline, paperPlaneOutline, trashOutline } from 'ionicons/icons';
import { firstValueFrom } from 'rxjs';
import { RpcApi } from '../../../generated/rpc-api';
import {
  InviteType,
  GroupKind,
  type MemberSummary,
  type InviteMedal,
  type InviteRequirement,
  type InviteResponse,
  type SnowflakeID,
} from '../../../generated/models';
import { decodeId } from '../../api/snowflake-id';
import { isGroupChatWriteRestrictedError, RpcError, RpcErrorCode } from '../../api/rpc-error';
import { copyText } from '../../api/clipboard';
import { inviteStatus, InviteStatus } from '../invite';
import { ChatStore } from '../chat-store';
import { SpeakingAction, speakingErrorMode } from '../speaking';
import { ChatPicker, ChatPickerScope, type ChatPickerTarget, type ChooseChat } from '../chat-picker/chat-picker';
import { ChatAvatar } from '../chat-avatar/chat-avatar';
import { DiscardChanges } from '../../navigation/discard-changes';

enum Condition {
  Chat = 'chatMembership',
  ReadAccess = 'minimumReadAccess',
  Medals = 'medals',
}

enum Combination {
  All = 'allOf',
  Any = 'anyOf',
}

function conditions(rule?: InviteRequirement): InviteRequirement[] {
  if (!rule) return [];
  return 'rules' in rule ? rule.rules : [rule];
}

enum ApprovalVerification {
  Message = 'message',
  Question = 'question',
}

enum InvitePicker {
  User,
  GroupCondition,
  Destination,
}

enum InviteAction {
  Create,
  CreateAndSend,
  Share,
  Revoke,
}
enum Expiry {
  Day = 'day',
  Week = 'week',
  Never = 'never',
  Custom = 'custom',
}
type InviteRecipient = ChatPickerTarget | Pick<MemberSummary, 'uid' | 'username'>;

interface InviteList {
  rows: InviteResponse[];
  cursor?: string;
  loading: boolean;
  loaded: boolean;
  error: boolean;
  failedMore: boolean;
}
const emptyList = (): InviteList => ({ rows: [], loading: false, loaded: false, error: false, failedMore: false });
type MedalCatalog = { status: 'loading' | 'error' } | { status: 'ready'; medals: InviteMedal[] };

@Component({
  selector: 'app-chat-invites',
  templateUrl: './chat-invites.html',
  styleUrl: './chat-invites.scss',
  imports: [
    PanelModalMotion,
    ContentScrollbars,
    LocalDatePipe,
    FormField,
    IonPopover,
    ChatPicker,
    ChatAvatar,
    IonToggle,
    IonIcon,
    IonList,
    IonNote,
    IonToast,
    IonToggle,
    IonItem,
    IonLabel,
    IonButton,
    IonButtons,
    IonSpinner,
    IonSearchbar,
    IonSelect,
    IonSelectOption,
    IonTextarea,
    IonModal,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonContent,
    TranslocoPipe,
  ],
})
export class ChatInvites {
  readonly chatId = input.required<SnowflakeID>();
  readonly active = input(true);
  private readonly api = inject(RpcApi);
  private readonly store = inject(ChatStore);
  private readonly destroy = inject(DestroyRef);
  private readonly alerts = inject(AlertController);
  protected readonly icons = { copyOutline, informationCircleOutline, linkOutline, paperPlaneOutline, trashOutline };
  private readonly transloco = inject(TranslocoService);
  protected readonly decodeId = decodeId;
  protected readonly Type = InviteType;
  protected readonly Action = InviteAction;
  protected readonly Status = InviteStatus;
  protected readonly Expiry = Expiry;
  protected readonly Picker = InvitePicker;
  protected readonly PickerScope = ChatPickerScope;
  protected readonly picker = signal<InvitePicker | undefined>(undefined);
  protected readonly disableTarget = (target: ChatPickerTarget) =>
    this.picker() === InvitePicker.Destination && this.store.groupChatWriteRestricted(target.chatId, target.kind);
  protected readonly editorReady = signal(false);
  protected readonly chooseChat: ChooseChat = (target, available) => {
    if (this.picker() === InvitePicker.GroupCondition) {
      this.requiredGroup.set(target);
      return true;
    }
    this.selectDestination(target);
    return this.confirmShare(available);
  };
  protected readonly list = signal<InviteList>(emptyList());
  protected readonly reading = computed(() => this.list().loading);
  protected readonly creating = signal(false);
  protected readonly selected = signal<InviteResponse | undefined>(undefined);
  protected readonly target = signal<MemberSummary | undefined>(undefined);
  protected readonly type = signal(InviteType.generic);
  protected readonly Requirement = Condition;
  protected readonly Combination = Combination;
  protected readonly requirement = signal<InviteRequirement | undefined>(undefined);
  private readonly confirmedGroup = signal<ChatPickerTarget | undefined>(undefined);
  protected readonly editingConditions = signal(false);
  protected readonly enabled = signal(new Set<Condition>());
  protected readonly combination = signal(Combination.All);
  protected readonly accessGroupsRequested = signal(false);
  protected readonly accessGroups = rxResource({
    params: () =>
      this.active() && this.editingConditions() && this.accessGroupsRequested() ? this.chatId() : undefined,
    stream: ({ params }) => this.api.invites.readAccessGroups({ chatId: params }),
  });
  protected readonly qualifyingGroups = computed(() => {
    const minimum = this.values().minimumReadAccess;
    if (minimum == null || !this.accessGroups.hasValue()) return [];
    return this.accessGroups.value().groups.filter((group) => group.readAccess >= minimum);
  });
  protected readonly selectedMedals = signal<number[]>([]);
  protected readonly medalPickerOpen = signal(false);
  protected readonly medalQuery = signal('');
  protected readonly draftMedals = signal(new Set<number>());
  protected readonly filteredMedals = computed(() => {
    const query = this.medalQuery().trim().toLowerCase();
    return query ? this.medals().filter((medal) => medal.name.toLowerCase().includes(query)) : this.medals();
  });
  private readonly medalCatalog = signal<MedalCatalog | undefined>(undefined);
  protected readonly medals = computed(() => {
    const catalog = this.medalCatalog();
    return catalog?.status === 'ready' ? catalog.medals : [];
  });
  protected readonly medalCatalogStatus = computed(() => this.medalCatalog()?.status);
  private readonly medalNames = computed(() => new Map(this.medals().map(({ id, name }) => [id, name])));
  protected readonly requiresApproval = signal(false);
  protected readonly Verification = ApprovalVerification;
  protected readonly verification = signal(ApprovalVerification.Message);
  private readonly questionField = viewChild('questionField', { read: ElementRef<HTMLElement> });
  protected readonly multilineQuestion = signal(false);
  protected readonly asksQuestion = computed(
    () =>
      this.type() === InviteType.generic &&
      this.requiresApproval() &&
      this.verification() === ApprovalVerification.Question,
  );
  private readonly directGroup = computed(() =>
    this.type() === InviteType.generic && this.requirement()?.type !== Combination.Any
      ? this.confirmedGroup()
      : undefined,
  );
  protected readonly canSendDirect = computed(() => this.type() === InviteType.targeted || !!this.directGroup());
  protected readonly expiry = signal(Expiry.Week);
  protected readonly values = signal({ expiry: '', approvalQuestion: '', minimumReadAccess: null as number | null });
  protected readonly fields = form(this.values, (path) => {
    disabled(path.expiry, () => this.busy());
    disabled(path.approvalQuestion, () => this.busy());
    disabled(path.minimumReadAccess, () => this.busy());
    min(path.minimumReadAccess, 0);
    max(path.minimumReadAccess, 10);
    required(path.approvalQuestion);
    pattern(path.approvalQuestion, /\S/);
    maxLength(path.approvalQuestion, 100);
  });
  protected readonly inputInvalid = signal(false);
  protected readonly requiredGroup = signal<ChatPickerTarget | undefined>(undefined);
  protected readonly directSendRestricted = computed(() => {
    const target = this.directGroup();
    return !!target && this.store.groupChatWriteRestricted(target.chatId, target.kind);
  });
  protected readonly destination = signal<ChatPickerTarget | undefined>(undefined);
  protected readonly pending = signal<{ action: InviteAction; id?: SnowflakeID } | undefined>(undefined);
  protected readonly busy = computed(() => this.pending() != null);
  private readonly discardChanges = inject(DiscardChanges);
  protected readonly canDismiss = (_data?: unknown, role?: string) => {
    if (!this.creating() || role === 'navigate' || role === 'parent-dismissed' || role === 'parent-removed')
      return true;
    if (this.busy()) return false;
    const changed =
      this.type() !== InviteType.generic ||
      this.expiry() !== Expiry.Week ||
      !!this.values().expiry ||
      !!this.requirement() ||
      this.requiresApproval();
    return !changed || this.discardChanges.confirm();
  };
  private readonly sendDialogOpen = signal(false);
  protected readonly progress = computed(() => (this.sendDialogOpen() ? undefined : this.pending()));
  protected readonly operationError = signal<string | undefined>(undefined);
  protected readonly notice = signal<string | undefined>(undefined);
  private readonly now = signal(Date.now());
  protected readonly expiryInvalid = computed(
    () =>
      this.expiry() === Expiry.Custom &&
      (this.inputInvalid() ||
        !Number.isFinite(Date.parse(this.values().expiry)) ||
        Date.parse(this.values().expiry) <= this.now()),
  );
  protected readonly expiryPast = computed(
    () => this.expiry() === Expiry.Custom && Date.parse(this.values().expiry) <= this.now(),
  );
  protected readonly readAccessInvalid = computed(() => {
    const minimum = this.values().minimumReadAccess;
    return minimum != null && (!Number.isInteger(minimum) || this.fields.minimumReadAccess().invalid());
  });
  protected readonly canConfirmConditions = computed(() => {
    const enabled = this.enabled();
    return (
      (!enabled.has(Condition.Chat) || !!this.requiredGroup()) &&
      (!enabled.has(Condition.ReadAccess) || (this.values().minimumReadAccess != null && !this.readAccessInvalid())) &&
      (!enabled.has(Condition.Medals) || (this.medalCatalogStatus() === 'ready' && this.selectedMedals().length > 0))
    );
  });
  protected readonly canCreate = computed(
    () =>
      !this.busy() &&
      !this.editingConditions() &&
      !this.expiryInvalid() &&
      (!this.asksQuestion() || this.fields.approvalQuestion().valid()) &&
      (this.type() !== InviteType.targeted || !!this.target()),
  );
  private context = 0;
  private sendAttempt?: { inviteId: SnowflakeID; destinationId: SnowflakeID; clientGeneratedId: string };
  constructor() {
    effect((onCleanup) => {
      const field = this.questionField()?.nativeElement;
      if (!field) return;
      const observer = new ResizeObserver(([entry]) => {
        const singleLineHeight = parseFloat(getComputedStyle(field).minHeight);
        this.multilineQuestion.set(entry.contentRect.height > singleLineHeight + 1);
      });
      observer.observe(field);
      onCleanup(() => observer.disconnect());
    });
    effect(() => {
      this.chatId();
      untracked(() => {
        this.context++;
        this.list.set(emptyList());
        this.medalCatalog.set(undefined);
        this.editingConditions.set(false);
        this.medalPickerOpen.set(false);
        this.creating.set(false);
        this.picker.set(undefined);
        this.editorReady.set(false);
        this.pending.set(undefined);
        this.sendDialogOpen.set(false);
      });
    });
    effect(() => {
      this.chatId();
      if (this.active())
        untracked(() => {
          if (!this.list().loaded) void this.load();
        });
    });
    effect(() => {
      if (
        this.active() &&
        !this.medalCatalog() &&
        ((this.editingConditions() && this.enabled().has(Condition.Medals)) ||
          this.list().rows.some((invite) =>
            conditions(invite.requirement).some((rule) => rule.type === Condition.Medals),
          ))
      ) {
        untracked(() => void this.loadMedals());
      }
    });
    // Expiration can change while this panel is left open.
    const timer = setInterval(() => {
      this.now.set(Date.now());
      const rows = this.list().rows.filter((row) => this.status(row) === InviteStatus.Active);
      if (rows.length !== this.list().rows.length) this.updateList({ rows });
    }, 1000);
    this.destroy.onDestroy(() => clearInterval(timer));
  }
  protected status(invite: InviteResponse) {
    return inviteStatus(invite, this.now());
  }
  private current(context: number) {
    return context === this.context && !this.destroy.destroyed;
  }
  private updateList(change: Partial<InviteList>) {
    this.list.update((list) => ({ ...list, ...change }));
  }
  private merge(rows: InviteResponse[], added: InviteResponse[]) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of added) byId.set(row.id, row);
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
  }
  protected async load(more = false) {
    const list = this.list();
    if (list.loading) return;
    const context = this.context;
    this.updateList({ loading: true, error: false, failedMore: more });
    try {
      const page = await firstValueFrom(
        this.api.invites.list({
          groupId: this.chatId(),
          activeOnly: true,
          limit: 30,
          after: more ? list.cursor : undefined,
        }),
      );
      if (!this.current(context)) return;
      this.updateList({
        rows: more ? this.merge(this.list().rows, page.invites) : page.invites,
        cursor: page.nextCursor,
        loaded: true,
      });
    } catch {
      if (this.current(context)) this.updateList({ error: true });
    } finally {
      if (this.current(context)) this.updateList({ loading: false });
    }
  }
  protected startCreate() {
    this.resetCreate();
    this.selected.set(undefined);
    this.creating.set(true);
  }
  protected async change(value: InviteType, menu?: IonPopover) {
    if (menu) await menu.dismiss();
    this.type.set(value);
    if (value === InviteType.targeted) this.picker.set(InvitePicker.User);
  }
  protected closePicker() {
    if (this.picker() === InvitePicker.User && !this.target()) this.type.set(InviteType.generic);
    this.picker.set(undefined);
  }
  protected openConditions() {
    const saved = this.requirement();
    const rules = conditions(saved);
    this.combination.set(saved?.type === Combination.Any ? Combination.Any : Combination.All);
    this.enabled.set(new Set(Object.values(Condition).filter((type) => rules.some((rule) => rule.type === type))));
    this.requiredGroup.set(this.confirmedGroup());
    const access = rules.find((rule) => rule.type === 'minimumReadAccess');
    this.fields.minimumReadAccess().value.set(access?.minimum ?? null);
    this.selectedMedals.set(rules.find((rule) => rule.type === 'medals')?.medalIds ?? []);
    this.accessGroupsRequested.set(false);
    this.editingConditions.set(true);
  }
  protected toggleCondition(type: Condition, checked: boolean) {
    const enabled = new Set(this.enabled());
    if (checked) enabled.add(type);
    else enabled.delete(type);
    this.enabled.set(enabled);
    if (!checked) return;
    if (type === Condition.Medals && !this.selectedMedals().length) this.openMedalPicker();
    if (type === Condition.Chat && !this.requiredGroup()) this.picker.set(InvitePicker.GroupCondition);
  }
  protected confirmConditions() {
    if (!this.canConfirmConditions()) return;
    const enabled = this.enabled();
    const rules: InviteRequirement[] = [];
    const group = enabled.has(Condition.Chat) ? this.requiredGroup() : undefined;
    if (group) rules.push({ type: 'chatMembership', chatId: group.chatId });
    if (enabled.has(Condition.ReadAccess)) {
      rules.push({ type: 'minimumReadAccess', minimum: this.values().minimumReadAccess! });
    }
    if (enabled.has(Condition.Medals)) rules.push({ type: 'medals', medalIds: this.selectedMedals() });
    this.confirmedGroup.set(group);
    this.requirement.set(rules.length > 1 ? { type: this.combination(), rules } : rules[0]);
    this.editingConditions.set(false);
  }
  protected async loadMedals() {
    if (this.medalCatalogStatus() === 'loading') return;
    const context = this.context;
    this.medalCatalog.set({ status: 'loading' });
    try {
      const { medals } = await firstValueFrom(this.api.invites.medalCatalog({ chatId: this.chatId() }));
      if (this.current(context)) this.medalCatalog.set({ status: 'ready', medals });
    } catch {
      if (this.current(context)) this.medalCatalog.set({ status: 'error' });
    }
  }
  protected openMedalPicker() {
    this.medalQuery.set('');
    this.draftMedals.set(new Set(this.selectedMedals()));
    this.medalPickerOpen.set(true);
  }
  protected toggleMedal(id: number) {
    const ids = new Set(this.draftMedals());
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    this.draftMedals.set(ids);
  }
  protected confirmMedals() {
    this.selectedMedals.set([...this.draftMedals()]);
    this.medalPickerOpen.set(false);
  }
  protected medalName(id: number) {
    return this.medalNames().get(id) || `#${id}`;
  }
  protected changeExpiry(value: unknown) {
    if (Object.values(Expiry).includes(value as Expiry)) {
      this.expiry.set(value as Expiry);
    }
  }
  protected resetCreate() {
    this.creating.set(false);
    this.type.set(InviteType.generic);
    this.expiry.set(Expiry.Week);
    this.values.set({ expiry: '', approvalQuestion: '', minimumReadAccess: null });
    this.target.set(undefined);
    this.requiredGroup.set(undefined);
    this.requirement.set(undefined);
    this.confirmedGroup.set(undefined);
    this.editingConditions.set(false);
    this.medalPickerOpen.set(false);
    this.selectedMedals.set([]);
    this.requiresApproval.set(false);
    this.verification.set(ApprovalVerification.Message);
    this.inputInvalid.set(false);
    this.operationError.set(undefined);
  }
  protected async create(andSend = false) {
    this.now.set(Date.now());
    if (!this.canCreate() || (andSend && (!this.canSendDirect() || this.directSendRestricted()))) return;
    const context = this.context;
    this.pending.set({ action: andSend ? InviteAction.CreateAndSend : InviteAction.Create });
    this.operationError.set(undefined);
    this.notice.set(undefined);
    const expiry = this.expiry();
    const expiresAt =
      expiry === Expiry.Never
        ? undefined
        : expiry === Expiry.Custom
          ? new Date(this.values().expiry).toISOString()
          : new Date(Date.now() + (expiry === Expiry.Day ? 1 : 7) * 86400000).toISOString();
    try {
      const available = () => this.current(context);
      let destination: ChatPickerTarget | undefined;
      if (andSend) {
        const recipient = this.type() === InviteType.targeted ? this.target()! : this.directGroup()!;
        destination = await this.checkRecipient(recipient, available);
        if (!destination || !(await this.confirmDestination(destination, available))) return;
      }
      const rule = this.type() === InviteType.generic ? this.requirement() : undefined;
      const result = await firstValueFrom(
        this.api.invites.create({
          chatId: this.chatId(),
          inviteType: this.type(),
          expiresAt,
          targetUid: this.type() === InviteType.targeted ? this.target()?.uid : undefined,
          requirement: rule,
          requiresApproval: this.type() === InviteType.generic && this.requiresApproval() ? true : undefined,
          approvalQuestion: this.asksQuestion() ? this.values().approvalQuestion.trim() : undefined,
        }),
      );
      if (!this.current(context)) return;
      const invite = {
        ...result,
        targetName: this.type() === InviteType.targeted ? this.target()?.username : undefined,
        requiredChatName: rule ? this.confirmedGroup()?.name : undefined,
      };
      this.updateList({ rows: this.merge(this.list().rows, [invite]) });
      if (destination) await this.share(invite, destination, available);
      else this.notice.set(this.transloco.translate('chats.invites.created'));
      if (this.current(context)) this.creating.set(false);
    } catch {
      if (this.current(context)) this.operationError.set('chats.invites.createFailed');
      return;
    } finally {
      if (this.current(context)) this.pending.set(undefined);
    }
  }
  protected async copy(invite: InviteResponse, codeOnly = false) {
    if (inviteStatus(invite) !== InviteStatus.Active) return;
    try {
      await copyText(codeOnly ? invite.code : new URL('/chats/join/' + invite.code, location.origin).href);
      this.notice.set(this.transloco.translate(codeOnly ? 'chats.invites.codeCopied' : 'chats.invites.copied'));
    } catch {
      this.notice.set(this.transloco.translate('chats.invites.copyFailed'));
    }
  }
  protected async revoke(invite: InviteResponse) {
    const context = this.context;
    const alert = await this.alerts.create({
      header: this.transloco.translate('chats.invites.revokeTitle'),
      cssClass: 'invite-revoke-confirmation',
      message: this.transloco.translate('chats.invites.revokeWarning'),
      buttons: [
        { text: this.transloco.translate('common.cancel'), role: 'cancel' },
        { text: this.transloco.translate('chats.invites.revoke'), role: 'confirm', cssClass: 'confirm-action' },
      ],
    });
    if (!this.current(context)) return;
    this.destroy.onDestroy(() => void alert.dismiss());
    await alert.present();
    if ((await alert.onDidDismiss()).role !== 'confirm' || !this.current(context) || this.busy()) return;
    this.pending.set({ action: InviteAction.Revoke, id: invite.id });
    try {
      await firstValueFrom(this.api.invites.delete({ inviteId: invite.id }));
      if (!this.current(context)) return;
      this.updateList({
        rows: this.list().rows.filter((row) => row.id !== invite.id),
      });
      this.notice.set(this.transloco.translate('chats.invites.revoked'));
    } catch {
      if (this.current(context)) this.notice.set(this.transloco.translate('chats.invites.revokeFailed'));
    } finally {
      if (this.current(context)) this.pending.set(undefined);
    }
  }
  protected async startShare(invite: InviteResponse) {
    if (this.busy() || inviteStatus(invite) !== InviteStatus.Active || this.inviteSendRestricted(invite)) return;
    this.selected.set(invite);
    this.operationError.set(undefined);
    if (invite.inviteType === InviteType.generic && invite.requiredChatId == null) {
      this.picker.set(InvitePicker.Destination);
      return;
    }
    this.destination.set(
      invite.requiredChatId != null
        ? {
            chatId: invite.requiredChatId,
            kind: GroupKind.group,
            name: invite.requiredChatName || decodeId(invite.requiredChatId),
            avatar: {},
            time: 0,
          }
        : undefined,
    );
    await this.confirmShare();
  }
  protected inviteSendRestricted(invite: InviteResponse) {
    return invite.requiredChatId != null && this.store.groupChatWriteRestricted(invite.requiredChatId, GroupKind.group);
  }
  private async confirmShare(available: () => boolean = () => true) {
    const invite = this.selected();
    if (!invite || this.busy()) return false;
    const context = this.context;
    const current = () => this.current(context) && available();
    this.pending.set({ action: InviteAction.Share, id: invite.id });
    this.notice.set(undefined);
    try {
      const recipient =
        invite.inviteType === InviteType.targeted
          ? { uid: invite.targetUid!, username: invite.targetName }
          : this.destination()!;
      const destination = await this.checkRecipient(recipient, current);
      if (!destination || !(await this.confirmDestination(destination, current))) return false;
      return await this.share(invite, destination, current);
    } finally {
      if (this.current(context)) this.pending.set(undefined);
    }
  }
  private async checkRecipient(recipient: InviteRecipient, available: () => boolean) {
    try {
      let destination: ChatPickerTarget;
      if ('uid' in recipient || recipient.kind === GroupKind.dm) {
        let uid: number | undefined;
        if ('uid' in recipient) uid = recipient.uid;
        else {
          if (!this.store.get(recipient.chatId)?.peer) await this.store.ensureDetails(recipient.chatId);
          if (!available()) return;
          uid = this.store.get(recipient.chatId)?.peer?.uid;
        }
        if (uid == null) {
          await this.sendProblem('chats.invites.sendUnavailable', available);
          return;
        }
        const relationship = await firstValueFrom(this.api.friends.getRelationship({ uid }));
        if (!available()) return;
        if (!relationship.dmChatId) {
          await this.sendProblem('chats.invites.noPrivateChat', available);
          return;
        }
        if (!relationship.canDm) {
          await this.sendProblem(
            relationship.blocking
              ? 'messages.composer.blockedSelf'
              : relationship.blockedBy
                ? 'messages.composer.blockedBy'
                : 'messages.composer.notFriends',
            available,
          );
          return;
        }
        destination = {
          chatId: relationship.dmChatId,
          kind: GroupKind.dm,
          name: 'uid' in recipient ? recipient.username || String(uid) : recipient.name,
          avatar: {},
          time: 0,
        };
      } else {
        destination = recipient;
        if (this.store.groupChatWriteRestricted(destination.chatId, destination.kind)) {
          await this.sendProblem('speaking.groupChatWriteRestricted', available);
          return;
        }
        await this.store.ensureDetails(destination.chatId);
      }
      if (!available()) return;
      const problem = this.destinationProblem(destination);
      if (problem) {
        await this.sendProblem(problem, available);
        return;
      }
      return destination;
    } catch (error) {
      await this.sendProblem(this.sendError(error, 'chats.invites.sendCheckFailed'), available);
      return;
    }
  }
  private destinationProblem(destination: ChatPickerTarget) {
    if (this.store.groupChatWriteRestricted(destination.chatId, destination.kind))
      return 'speaking.groupChatWriteRestricted';
    if (!this.store.isAccessible(destination.chatId)) return 'chats.invites.sendUnavailable';
    if (destination.kind !== GroupKind.dm && !this.store.canSpeak(destination.chatId, SpeakingAction.ChatMessage)) {
      const mode = this.store.speakingMode(destination.chatId);
      return mode ? `speaking.blocked.${mode}` : 'chats.invites.sendUnavailable';
    }
    return undefined;
  }
  private sendError(error: unknown, fallback: string) {
    if (isGroupChatWriteRestrictedError(error)) return 'speaking.groupChatWriteRestricted';
    const mode = speakingErrorMode(error);
    if (mode) return `speaking.blocked.${mode}`;
    if (error instanceof RpcError && (error.code === RpcErrorCode.Forbidden || error.code === RpcErrorCode.NotFound))
      return 'chats.invites.sendUnavailable';
    return fallback;
  }
  private async sendProblem(message: string, available: () => boolean) {
    if (!available()) return;
    const alert = await this.alerts.create({
      header: this.transloco.translate('chats.invites.cannotSend'),
      message: this.transloco.translate(message),
      buttons: [{ text: this.transloco.translate('common.confirm'), role: 'cancel' }],
    });
    await this.showSendDialog(alert, available);
  }
  private async confirmDestination(destination: ChatPickerTarget, available: () => boolean) {
    const canSend = () => available() && !this.store.groupChatWriteRestricted(destination.chatId, destination.kind);
    if (!canSend()) return false;
    const alert = await this.alerts.create({
      header: this.transloco.translate('chats.invites.share'),
      message: this.transloco.translate('chats.invites.sendConfirmation', {
        group: destination.name || this.transloco.translate('conversation.chat'),
      }),
      buttons: [
        { text: this.transloco.translate('common.cancel'), role: 'cancel' },
        { text: this.transloco.translate('chats.invites.send'), role: 'confirm' },
      ],
    });
    return this.showSendDialog(alert, canSend);
  }
  private async showSendDialog(alert: HTMLIonAlertElement, available: () => boolean) {
    if (!available()) return false;
    const context = this.context;
    this.sendDialogOpen.set(true);
    this.destroy.onDestroy(() => void alert.dismiss());
    try {
      await alert.present();
      return (await alert.onDidDismiss()).role === 'confirm' && available();
    } finally {
      if (this.current(context)) this.sendDialogOpen.set(false);
    }
  }
  protected selectDestination(group: ChatPickerTarget) {
    this.destination.set(group);
    this.operationError.set(undefined);
  }
  private async share(invite: InviteResponse, destination: ChatPickerTarget, available: () => boolean) {
    if (!available()) return false;
    const problem =
      inviteStatus(invite) !== InviteStatus.Active
        ? 'chats.invites.sendUnavailable'
        : this.destinationProblem(destination);
    if (problem) {
      await this.sendProblem(problem, available);
      return false;
    }
    if (this.sendAttempt?.inviteId !== invite.id || this.sendAttempt.destinationId !== destination.chatId)
      this.sendAttempt = {
        inviteId: invite.id,
        destinationId: destination.chatId,
        clientGeneratedId: crypto.randomUUID(),
      };
    try {
      await firstValueFrom(
        this.api.invites.send({
          sourceChatId: this.chatId(),
          inviteId: invite.id,
          destinationChatId: destination.chatId,
          clientGeneratedId: this.sendAttempt.clientGeneratedId,
        }),
      );
      if (!available()) return false;
      this.notice.set(
        this.transloco.translate('chats.invites.sharedTo', {
          group: destination.name || this.transloco.translate('conversation.chat'),
        }),
      );
      this.sendAttempt = undefined;
      return true;
    } catch (error) {
      await this.sendProblem(this.sendError(error, 'chats.invites.shareFailed'), available);
      return false;
    }
  }
}
