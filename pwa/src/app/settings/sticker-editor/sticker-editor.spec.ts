import { TestBed } from '@angular/core/testing';
import { IonModal } from '@ionic/angular';
import { By } from '@angular/platform-browser';
import { StickerPackVisibility } from '../../../generated/models';
import { StickerEditor } from './sticker-editor';
import { DiscardChanges } from '../../navigation/discard-changes';

describe('StickerEditor dismissal', () => {
  it.each([undefined, 'escape', 'back', 'backdrop'])(
    'confirms changed fields on %s dismissal and retains cancelled edits',
    async (role) => {
      const fixture = TestBed.createComponent(StickerEditor);
      fixture.componentRef.setInput('title', '贴纸');
      fixture.componentRef.setInput('initialName', '茶');
      const editor = fixture.componentInstance;
      const confirm = vi.spyOn(TestBed.inject(DiscardChanges), 'confirm').mockResolvedValue(false);
      expect(await editor['canDismiss'](undefined, role)).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      editor['value'].update((value) => ({ ...value, name: '新名称' }));
      expect(await editor['canDismiss'](undefined, role)).toBe(false);
      expect(editor['value']().name).toBe('新名称');
      confirm.mockResolvedValue(true);
      expect(await editor['canDismiss'](undefined, role)).toBe(true);
    },
  );
  it('offers visibility only when editing a pack, and submits it with the name on save', () => {
    vi.spyOn(IonModal.prototype, 'isOpen', 'set').mockImplementation(() => {});
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('title', '编辑贴纸包');
    fixture.componentRef.setInput('initialName', '茶');
    fixture.componentRef.setInput('initialVisibility', StickerPackVisibility.public);
    fixture.detectChanges();
    fixture.debugElement.query(By.directive(IonModal)).nativeElement.dispatchEvent(new CustomEvent('ionMount'));
    fixture.detectChanges();
    const editor = fixture.componentInstance;
    const confirmed = vi.fn();
    editor.confirmed.subscribe(confirmed);
    expect(editor['unchanged']()).toBe(true);
    fixture.nativeElement
      .querySelector('ion-select')
      .dispatchEvent(new CustomEvent('ionChange', { detail: { value: StickerPackVisibility.private } }));
    expect(confirmed).not.toHaveBeenCalled();
    expect(editor['unchanged']()).toBe(false);
    editor['submit']();
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({
      name: '茶',
      emoji: '',
      visibility: StickerPackVisibility.private,
    });
    fixture.componentRef.setInput('initialVisibility', undefined);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('ion-select')).toBeNull();
    vi.restoreAllMocks();
  });
  it('keeps the save label mounted and blocks both actions while saving', () => {
    using modal = vi.spyOn(IonModal.prototype, 'isOpen', 'set').mockImplementation(() => {});
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('title', '创建贴纸包');
    fixture.componentInstance['value'].set({ name: '茶', emoji: '' });
    fixture.detectChanges();
    fixture.debugElement.query(By.directive(IonModal)).nativeElement.dispatchEvent(new CustomEvent('ionMount'));
    fixture.detectChanges();
    const [cancel, save] = fixture.nativeElement.querySelectorAll('ion-header ion-button');
    const label = save.querySelector('.action-label');
    expect(label.textContent.trim()).toBe('保存');
    expect(save.disabled).toBe(false);
    fixture.componentRef.setInput('busy', true);
    fixture.detectChanges();
    expect(cancel.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    expect(save.querySelector('.busy .action-label')).toBe(label);
    expect(save.querySelector('ion-spinner')).not.toBeNull();
    fixture.componentRef.setInput('busy', false);
    fixture.detectChanges();
    expect(save.querySelector('.action-label')).toBe(label);
    expect(save.querySelector('ion-spinner')).toBeNull();
    expect(save.disabled).toBe(false);
  });
  it('validates whole emoji sequences rather than code points', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('title', '贴纸');
    fixture.componentRef.setInput('withEmoji', true);
    const editor = fixture.componentInstance;
    for (const emoji of ['👨‍👩‍👧‍👦', '👩🏽‍💻🇨🇳1️⃣👍🏿', ' 👍 ']) {
      editor['value'].set({ name: '', emoji });
      expect(editor['validEmoji']()).toBe(true);
    }
    for (const emoji of ['', 'hello🍵', '🍵 🍵', '🍵🍵🍵🍵🍵']) {
      editor['value'].set({ name: '', emoji });
      expect(editor['validEmoji']()).toBe(false);
    }
  });
  it('allows a name without an emoji and keeps the entered text', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('withEmoji', true);
    const editor = fixture.componentInstance;
    const confirmed = vi.fn();
    editor.confirmed.subscribe(confirmed);
    editor['value'].set({ emoji: '', name: ' 茶 Tea ' });
    editor['submit']();
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({ emoji: '', name: '茶 Tea' });
  });
  it('validates the width and characters of the sticker name', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('withEmoji', true);
    const editor = fixture.componentInstance;
    editor['value'].set({ name: '这也太好笑了吧', emoji: '' });
    expect(editor['nameWidth']()).toBe(14);
    expect(editor['nameError']()).toBe('stickers.nameTooLong');
    expect(editor['cannotSave']()).toBe(true);
    editor['value'].set({ name: '这也太好笑了', emoji: '' });
    expect(editor['cannotSave']()).toBe(false);
    editor['value'].set({ name: 'New 🍵', emoji: '' });
    expect(editor['cannotSave']()).toBe(true);
  });
  it('allows clearing all fields only in edit mode', () => {
    using modal = vi.spyOn(IonModal.prototype, 'isOpen', 'set').mockImplementation(() => {});
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('title', '贴纸');
    fixture.componentRef.setInput('withEmoji', true);
    fixture.detectChanges();
    fixture.debugElement.query(By.directive(IonModal)).nativeElement.dispatchEvent(new CustomEvent('ionMount'));
    fixture.detectChanges();
    const name = fixture.nativeElement.querySelectorAll('ion-input')[1] as HTMLIonInputElement;
    const editor = fixture.componentInstance;
    expect(editor['validEmoji']()).toBe(false);
    expect(name.label).toBe('名称');
    expect(name.placeholder).toBe('表情和名称至少填一项');
    editor['chooseEmoji']('🍵');
    fixture.detectChanges();
    expect(name.placeholder).toBeFalsy();
    const remove = vi.fn();
    editor.removeRequested.subscribe(remove);
    expect(fixture.nativeElement.querySelector('.remove-sticker')).toBeNull();
    fixture.componentRef.setInput('sticker', {
      emoji: '🍵',
      name: 'Tea',
      media: { contentType: 'image/webp', url: '/tea.webp' },
    });
    expect(editor['value']().name).toBe('Tea');
    expect(editor['unchanged']()).toBe(true);
    editor['value'].set({ emoji: '', name: '' });
    fixture.detectChanges();
    expect(name.placeholder).toBeFalsy();
    expect(editor['validEmoji']()).toBe(true);
    expect(editor['unchanged']()).toBe(false);
    expect(fixture.nativeElement.querySelector('.preview img').getAttribute('src')).toBe('/tea.webp');
    const action = fixture.nativeElement.querySelector('.remove-sticker');
    expect(action.textContent.trim()).toBe('从贴纸包移除');
    action.click();
    expect(remove).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('busy', true);
    fixture.componentRef.setInput('removing', true);
    fixture.detectChanges();
    expect(action.querySelector('ion-spinner')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('ion-header ion-spinner')).toBeNull();
  });
  it('appends picked emoji to the editable field and closes the panel', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('title', '贴纸');
    fixture.componentRef.setInput('withEmoji', true);
    const editor = fixture.componentInstance;
    editor['openEmojiPicker']();
    expect(editor['choosingEmoji']()).toBe(true);
    editor['chooseEmoji']('🍵');
    editor['chooseEmoji']('🍰');
    expect(editor['value']().emoji).toBe('🍵🍰');
    expect(editor['choosingEmoji']()).toBe(false);
  });
  it('returns from emoji selection without clearing the sticker form', () => {
    const isOpen = vi.spyOn(IonModal.prototype, 'isOpen', 'set').mockImplementation(() => {});
    try {
      const fixture = TestBed.createComponent(StickerEditor);
      fixture.componentRef.setInput('title', '贴纸');
      fixture.componentRef.setInput('withEmoji', true);
      const editor = fixture.componentInstance;
      const value = { name: '茶', emoji: '🍵' };
      editor['value'].set(value);
      editor['openEmojiPicker']();
      fixture.detectChanges();
      const picker = fixture.nativeElement.querySelector('ion-modal.emoji-panel-modal');
      picker.dispatchEvent(new CustomEvent('ionMount'));
      fixture.detectChanges();
      expect(picker.querySelector('app-modal-button button[title="关闭"]')).toBeNull();
      picker.querySelector('app-modal-button button[title="返回"]').click();
      expect(editor['choosingEmoji']()).toBe(false);
      expect(editor['value']()).toEqual(value);
    } finally {
      isOpen.mockRestore();
    }
  });
  it('allows saved and navigation dismissal while blocking cancellation during a save', async () => {
    TestBed.overrideComponent(StickerEditor, {
      set: { template: '<ion-modal [canDismiss]="canDismiss" />' },
    });
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('title', '贴纸');
    fixture.componentRef.setInput('busy', true);
    fixture.detectChanges();
    const modal: HTMLIonModalElement = fixture.nativeElement.querySelector('ion-modal');
    const canDismiss = modal.canDismiss as (_data?: unknown, role?: string) => Promise<boolean>;
    expect(await canDismiss()).toBe(false);
    expect(await canDismiss(undefined, 'backdrop')).toBe(false);
    for (const role of ['saved', 'navigate', 'parent-dismissed', 'parent-removed']) {
      expect(await canDismiss(undefined, role)).toBe(true);
    }
    modal.dismiss = vi.fn().mockResolvedValue(true);
    await fixture.componentInstance.dismiss();
    expect(modal.dismiss).toHaveBeenCalledWith(undefined, 'saved');
  });
});
