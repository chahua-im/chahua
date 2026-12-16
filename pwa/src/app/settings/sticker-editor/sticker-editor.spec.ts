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
  it('allows just a name and preserves translations while switching languages', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('withEmoji', true);
    const editor = fixture.componentInstance;
    editor['selectLanguage']('zh-CN');
    editor['value'].set({ emoji: '', name: ' 茶 ' });
    editor['selectLanguage']('en');
    expect(editor['value']().name).toBe('');
    expect(editor['validEmoji']()).toBe(true);
    editor['value'].set({ emoji: '', name: 'Tea' });
    editor['selectLanguage']('zh-CN');
    expect(editor['value']().name).toBe('茶');
    expect(editor['names']()).toEqual({ 'zh-CN': '茶', en: 'Tea' });
  });
  it('checks every changed translation and allows an unchanged legacy name', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('withEmoji', true);
    fixture.componentRef.setInput('sticker', { name: { en: 'Old long name 🍵' } });
    const editor = fixture.componentInstance;
    editor['selectLanguage']('zh-CN');
    editor['value'].set({ name: '这也太好笑了吧', emoji: '' });
    expect(editor['nameWidth']()).toBe(14);
    editor['selectLanguage']('en');
    expect(editor['nameError']()?.tag).toBe('zh-CN');
    expect(editor['cannotSave']()).toBe(true);
    editor['selectLanguage']('zh-CN');
    editor['value'].set({ name: '这也太好笑了', emoji: '' });
    expect(editor['cannotSave']()).toBe(false);
    editor['selectLanguage']('en');
    editor['value'].set({ name: 'New 🍵', emoji: '' });
    expect(editor['cannotSave']()).toBe(true);
  });
  it('allows clearing all fields only in edit mode', () => {
    const fixture = TestBed.createComponent(StickerEditor);
    fixture.componentRef.setInput('withEmoji', true);
    const editor = fixture.componentInstance;
    expect(editor['validEmoji']()).toBe(false);
    fixture.componentRef.setInput('sticker', { emoji: '🍵', name: { en: 'Tea' } });
    editor['selectLanguage']('en');
    editor['value'].set({ emoji: '', name: '' });
    expect(editor['validEmoji']()).toBe(true);
    expect(editor['names']()).toEqual({});
    expect(editor['unchanged']()).toBe(false);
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
