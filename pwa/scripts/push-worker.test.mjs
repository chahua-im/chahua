import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

const source = await readFile(new URL('../public/serviceWorker.js', import.meta.url), 'utf8');
function worker(
  existing = [],
  {
    dbFactory = new IDBFactory(),
    now = Date.now(),
    failShow = false,
    development = false,
    languages = ['en'],
    fetch = async () => ({ status: 200 }),
  } = {},
) {
  const listeners = new Map();
  const shown = [];
  const badges = [];
  const errors = [];
  const imports = [];
  const notifications = [...existing];
  const opened = [];
  const clients = [];
  let skipped = false;
  let claimed = false;
  let diagnosticUid = null;
  const context = {
    URL,
    Headers,
    TextEncoder,
    indexedDB: dbFactory,
    IDBKeyRange,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    console: { error: (...args) => errors.push(args) },
    importScripts: (url) => {
      imports.push(url);
      // Model Angular's fetch ownership and its offline 504, not a second observer handler.
      context.self.addEventListener('fetch', (event) => {
        event.respondWith(context.self.fetch(event.request).catch(() => ({ status: 504 })));
      });
    },
    self: {
      location: { href: `https://chat.example/serviceWorker.js${development ? '?development=1' : ''}` },
      fetch,
      skipWaiting: async () => {
        skipped = true;
      },
      clients: {
        matchAll: async () => clients,
        openWindow: async (url) => opened.push(url),
        claim: async () => {
          claimed = true;
        },
      },
      addEventListener: (name, handler) => listeners.set(name, handler),
      registration: {
        scope: 'https://chat.example/',
        getNotifications: async () => notifications.filter((n) => !n.closed),
        showNotification: async (title, options) => {
          if (failShow) throw new Error('Display failed');
          shown.push([title, options]);
          notifications.push({
            ...options,
            closed: false,
            close() {
              this.closed = true;
            },
          });
        },
      },
      navigator: {
        languages,
        setAppBadge: async (value) => badges.push(value),
        clearAppBadge: async () => badges.push(0),
      },
    },
  };
  vm.runInNewContext(source, context);
  return {
    dbFactory,
    listeners,
    get skipped() {
      return skipped;
    },
    get claimed() {
      return claimed;
    },
    lifecycle: async (name) => {
      let pending;
      listeners.get(name)({
        waitUntil: (value) => {
          pending = value;
        },
      });
      await pending;
    },
    opened,
    clients,
    click: async (data) => {
      let pending;
      let stopped = false;
      listeners.get('notificationclick')({
        notification: { data, close() {} },
        action: '',
        stopImmediatePropagation() {
          stopped = true;
        },
        waitUntil(value) {
          pending = value;
        },
      });
      await pending;
      return stopped;
    },
    shown,
    badges,
    errors,
    imports,
    notifications,
    fetch: (...args) => context.self.fetch(...args),
    dispatchFetch: (request) => {
      let response;
      listeners.get('fetch')({
        request,
        respondWith: (value) => {
          response = value;
        },
      });
      return response;
    },
    diagnostics: async (action = 'snapshot', uid = diagnosticUid) => {
      let pending;
      let reply;
      listeners.get('message')({
        data: { type: 'CHAHUA_DIAGNOSTICS', action, uid },
        ports: [
          {
            postMessage: (value) => {
              reply = value;
            },
          },
        ],
        waitUntil: (value) => {
          pending = value;
        },
      });
      await pending;
      return reply.events;
    },
    command: (data, source) => {
      if (data.type === 'CHAHUA_SESSION') diagnosticUid = data.uid;
      let pending;
      listeners.get('message')({
        data,
        source,
        waitUntil: (value) => (pending = value),
      });
      return pending;
    },
    push: (payload) => {
      let pending;
      listeners.get('push')({
        data: { json: () => payload },
        waitUntil: (value) => {
          pending = value;
        },
      });
      return pending;
    },
  };
}
const payload = {
  type: 'newMessage',
  title: '茶话',
  body: 'Alice: hello',
  unreadCount: 3,
  data: { chatId: '90071992547409931', messageId: '90071992547409933', threadRootId: '90071992547409932' },
};

test('offline sticker alerts preserve the sender and reply prefix and localize only the sticker label', async () => {
  for (const [locale, expected] of [
    ['zh-TW', '[貼紙] 🍵 茶'],
    ['en', '[Sticker] 🍵 茶'],
  ]) {
    const settings = worker();
    await settings.command({ type: 'CHAHUA_SESSION', uid: 7, locale });
    const cold = worker([], { dbFactory: settings.dbFactory });
    await cold.push({
      ...payload,
      type: 'reply',
      senderName: '[Sticker]',
      body: '[Sticker] replied to your message: [Sticker] 🍵 茶',
      messagePreview: { messageType: 'sticker', sticker: { emoji: '🍵', name: '茶' } },
    });
    assert.equal(cold.shown[0][1].body, '[Sticker] replied to your message: ' + expected);
  }
});

test('a restarted worker renders only marked mentions from the device catalog without fetching', async () => {
  const text = '😀 @Everyone: @Everyone `@[all]` @Everyone';
  const first = text.indexOf(': ') + 2;
  for (const locale of ['zh-CN', 'zh-TW', 'en']) {
    const { messages } = JSON.parse(await readFile(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8'));
    const label = '@' + messages.composer.allMembers;
    const settings = worker();
    await settings.command({ type: 'CHAHUA_SESSION', uid: 7, locale });
    const cold = worker([], {
      dbFactory: settings.dbFactory,
      languages: ['zh-HK'],
      fetch: () => assert.fail('offline'),
    });
    await cold.push({
      ...payload,
      type: 'newMessage',
      body: 'unused DM reply body',
      ordinaryMessageBody: '@Everyone: ' + text,
      messagePreview: { message: text, allMentionOffsets: [first, text.lastIndexOf('@Everyone')] },
    });
    assert.equal(cold.shown[0][1].body, `@Everyone: 😀 @Everyone: ${label} \`@[all]\` ${label}`);
  }
});

test('automatic language applies after a preference is cleared and clips the localized preview at 100 characters', async () => {
  const settings = worker();
  await settings.command({ type: 'CHAHUA_SESSION', uid: 7, locale: 'en' });
  await settings.command({ type: 'CHAHUA_SESSION', uid: 7, locale: null });
  const cold = worker([], { dbFactory: settings.dbFactory, languages: ['ja', 'zh-Hant-HK'] });
  const lead = '😀'.repeat(94);
  const text = lead + '@Everyone12';
  await cold.push({
    ...payload,
    body: 'Alice: ' + lead + '@Every…',
    messagePreview: { message: text, allMentionOffsets: [lead.length] },
  });
  assert.equal(cold.shown[0][1].body, 'Alice: ' + lead + '@全體成員1…');
});

test('ordinary bodies, literal tokens and file summaries keep their existing text', async () => {
  const instance = worker([], { languages: ['zh-CN'] });
  for (const [i, [body, messagePreview]] of [
    ['Alice replied to your message: @Everyone @[all]', { message: '@Everyone @[all]' }],
    ['Alice: [Attachment]', { message: '@Everyone', allMentionOffsets: [0] }],
  ].entries()) {
    await instance.push({ ...payload, body, messagePreview, data: { ...payload.data, messageId: String(i + 1) } });
    assert.equal(instance.shown[i][1].body, body);
  }
});

test('extends Angular caching and emits exactly one existing-format notification with lossless thread navigation', async () => {
  const instance = worker();
  await instance.push(payload);
  assert.deepEqual(instance.imports, ['./ngsw-worker.js']);
  assert.equal(instance.shown.length, 1);
  const [title, notification] = instance.shown[0];
  assert.equal(title, payload.title);
  assert.equal(notification.body, payload.body);
  assert.equal(notification.tag, 'msg_90071992547409933');
  assert.equal(notification.data.onActionClick.default.operation, 'focusLastFocusedOrOpen');
  assert.equal(
    notification.data.onActionClick.default.url,
    'chats/chat/90071992547409931/thread/90071992547409932#msg=90071992547409933',
  );
  assert.deepEqual(instance.badges, [3]);
});

test('normal chat notifications open the current Angular chat route and zero unread clears the badge', async () => {
  const instance = worker();
  await instance.push({ ...payload, unreadCount: 0, data: { chatId: '42', messageId: '43' } });
  assert.equal(instance.shown[0][1].data.onActionClick.default.url, 'chats/chat/42#msg=43');
  assert.deepEqual(instance.badges, [0]);
});

test('does not duplicate native Angular payloads and never accepts an external navigation target', async () => {
  const instance = worker();
  await instance.push({ notification: { title: 'native' } });
  assert.equal(instance.shown.length, 0);
  await instance.push({ ...payload, data: { chatId: '//evil.example', target: 'https://evil.example' } });
  assert.equal(instance.shown[0][1].data.onActionClick.default.url, 'chats');
});

test('contains malformed payload failures and continues processing subsequent notifications', async () => {
  const instance = worker();
  await instance.push({ type: 'newMessage', title: 'invalid' });
  assert.equal(instance.errors.length, 1);
  assert.equal(instance.shown.length, 0);
  await instance.command({ type: 'CHAHUA_NOTIFY', payload });
  assert.equal(instance.shown.length, 1);
  assert.equal(instance.errors.length, 1);
});

test('a page message displays a system notification without waiting for Push', async () => {
  const instance = worker();
  await instance.command({ type: 'CHAHUA_NOTIFY', payload, suppress: false });
  assert.equal(instance.shown.length, 1);
  assert.equal(instance.shown[0][0], payload.title);
  assert.equal(instance.shown[0][1].body, payload.body);
});

test('deduplicates concurrent local notification and Push delivery in either order', async () => {
  for (const pushFirst of [false, true]) {
    const instance = worker();
    const local = () => instance.command({ type: 'CHAHUA_NOTIFY', payload, suppress: false });
    const push = () => instance.push(payload);
    await Promise.all(pushFirst ? [push(), local()] : [local(), push()]);
    assert.equal(instance.shown.length, 1);
  }
});

test('reading the current conversation suppresses its delayed Push without suppressing older message IDs', async () => {
  const instance = worker();
  await instance.command({ type: 'CHAHUA_NOTIFY', payload, suppress: true });
  await instance.push(payload);
  assert.equal(instance.shown.length, 0);
  await instance.push({ ...payload, data: { ...payload.data, messageId: '90071992547409930' } });
  assert.equal(instance.shown.length, 1);
});

test('a Push shown first prevents a duplicate online system notification', async () => {
  const instance = worker();
  await instance.push(payload);
  await instance.command({ type: 'CHAHUA_NOTIFY', payload, suppress: false });
  assert.equal(instance.shown.length, 1);
});

test('restores deduplication from notifications still visible after a worker restart', async () => {
  const instance = worker([{ data: payload.data }]);
  await instance.push(payload);
  assert.equal(instance.shown.length, 0);
});

test('reading a scope closes only messages through its read boundary, including delayed delivery', async () => {
  const instance = worker();
  await instance.push(payload);
  await instance.push({ ...payload, data: { ...payload.data, messageId: '90071992547409934' } });
  await instance.push({ ...payload, data: { chatId: payload.data.chatId, messageId: '90071992547409935' } });
  await instance.command({ type: 'CHAHUA_CLOSE', ...payload.data, readThrough: payload.data.messageId });
  assert.equal(instance.notifications[0].closed, true);
  assert.equal(instance.notifications[1].closed, false);
  assert.equal(instance.notifications[2].closed, false);
  await instance.push({ ...payload, data: { ...payload.data, messageId: '90071992547409932' } });
  assert.equal(instance.shown.length, 3);
});

test('recall closes exact notifications and turning notifications off closes the remainder', async () => {
  const instance = worker();
  await instance.push(payload);
  await instance.command({ type: 'CHAHUA_CLOSE', messageIds: [payload.data.messageId] });
  assert.equal(instance.notifications[0].closed, true);
  await instance.push({ ...payload, data: { ...payload.data, messageId: '90071992547409934' } });
  await instance.command({ type: 'CHAHUA_CLOSE', all: true });
  assert.ok(instance.notifications.every((n) => n.closed));
});

test('remembers dismissed and suppressed messages across worker restarts', async () => {
  const first = worker();
  await first.push(payload);
  first.notifications[0].close();
  const second = worker(first.notifications, { dbFactory: first.dbFactory });
  await second.push(payload);
  assert.equal(second.shown.length, 0);
  const suppressed = { ...payload, data: { ...payload.data, messageId: '51' } };
  await second.command({ type: 'CHAHUA_NOTIFY', payload: suppressed, suppress: true });
  const third = worker([], { dbFactory: first.dbFactory });
  await third.push(suppressed);
  assert.equal(third.shown.length, 0);
});

test('persists read scopes and recalled IDs without dropping unrelated or out-of-order messages', async () => {
  const first = worker();
  await first.command({ type: 'CHAHUA_CLOSE', ...payload.data, readThrough: payload.data.messageId });
  await first.command({ type: 'CHAHUA_CLOSE', messageIds: ['51'] });
  const second = worker([], { dbFactory: first.dbFactory });
  await second.push(payload);
  await second.push({ ...payload, data: { chatId: '42', messageId: '51' } });
  assert.equal(second.shown.length, 0);
  await second.push({ ...payload, data: { chatId: payload.data.chatId, messageId: '101' } });
  await second.push({ ...payload, data: { chatId: payload.data.chatId, messageId: '100' } });
  assert.equal(second.shown.length, 2);
});

test('does not evict records after 512 newer messages and expires them after the push delivery window', async () => {
  const now = Date.now();
  const first = worker([], { now });
  await first.command({ type: 'CHAHUA_CLOSE', messageIds: Array.from({ length: 514 }, (_, i) => String(i + 1)) });
  const within = worker([], { dbFactory: first.dbFactory, now: now + 29 * 86400000 });
  await within.push({ ...payload, data: { chatId: '42', messageId: '1' } });
  assert.equal(within.shown.length, 0);
  const expired = worker([], { dbFactory: first.dbFactory, now: now + 31 * 86400000 });
  await expired.push({ ...payload, data: { chatId: '42', messageId: '1' } });
  assert.equal(expired.shown.length, 1);
});

test('keeps notification history separate for each account and suppresses pushes after sign-out', async () => {
  const first = worker();
  await first.command({ type: 'CHAHUA_SESSION', uid: 1 });
  await first.push(payload);
  await first.command({ type: 'CHAHUA_SESSION', uid: 2 });
  await first.push(payload);
  assert.equal(first.shown.length, 2);
  await first.command({ type: 'CHAHUA_SESSION', uid: 1 });
  await first.push(payload);
  assert.equal(first.shown.length, 2);
  await first.command({ type: 'CHAHUA_SESSION', uid: null });
  const next = worker([], { dbFactory: first.dbFactory });
  await next.push(payload);
  assert.equal(next.shown.length, 0);
});

test('failed display is not persisted as a handled message', async () => {
  const first = worker([], { failShow: true });
  await first.push(payload);
  const second = worker([], { dbFactory: first.dbFactory });
  await second.push(payload);
  assert.equal(second.shown.length, 1);
});

test('opens a legacy notification using its message IDs when no page is running', async () => {
  const instance = worker();
  assert.equal(await instance.click({ ...payload.data, target: 'https://evil.example' }), true);
  assert.deepEqual(instance.opened, [
    'https://chat.example/chats/chat/90071992547409931/thread/90071992547409932#msg=90071992547409933',
  ]);
});

test('a notification defers the foreground update only for the window it wakes', async () => {
  const instance = worker([], { now: 100 });
  const canReload = async (id, hiddenAt) => {
    let reply;
    await instance.command(
      { type: 'CHAHUA_CHECK_RESUME', nonce: 42, hiddenAt },
      { id, postMessage: (message) => (reply = message) },
    );
    assert.equal(reply.type, 'CHAHUA_RESUME_CHECKED');
    assert.equal(reply.nonce, 42);
    return reply.allowReload;
  };
  instance.clients.push({
    id: 'latest',
    visibilityState: 'hidden',
    focus: async () => assert.equal(await canReload('latest', 90), false),
    postMessage() {},
  });
  assert.equal(await canReload('latest', 90), true);
  for (const modern of [true, false]) {
    const data = modern
      ? { ...payload.data, onActionClick: { default: { operation: 'focusLastFocusedOrOpen' } } }
      : payload.data;
    assert.equal(await instance.click(data), !modern);
    assert.equal(await canReload('latest', 90), false);
    assert.equal(await canReload('other', 90), true);
    assert.equal(await canReload('latest', 101), true);
  }
});

test('legacy notification focuses a warm page without navigating or reloading it', async () => {
  const instance = worker();
  const messages = [];
  let focused = false;
  instance.clients.push({
    visibilityState: 'hidden',
    focus: async () => {
      focused = true;
    },
    postMessage: (data) => messages.push(data),
  });
  await instance.click(payload.data);
  assert.equal(focused, true);
  assert.equal(instance.opened.length, 0);
  assert.equal(messages[0].type, 'NOTIFICATION_CLICK');
  assert.equal(messages[1].type, 'OPEN_NOTIFICATION_TARGET');
  assert.equal(await instance.click({ ...payload.data, onActionClick: {} }), false);
});

test('the first Angular account keeps upgrade-era notifications and adopts their IDs for deduplication', async () => {
  const notification = {
    data: payload.data,
    closed: false,
    close() {
      this.closed = true;
    },
  };
  const instance = worker([notification]);
  await instance.command({ type: 'CHAHUA_SESSION', uid: 7 });
  assert.equal(notification.closed, false);
  await instance.push(payload);
  assert.equal(instance.shown.length, 0);
});

test('DM mentions and replies use ordinary body and deduplicate across worker restart', async () => {
  for (const type of ['mention', 'reply']) {
    for (const threadRootId of [undefined, payload.data.threadRootId]) {
      const w = worker();
      const dm = {
        ...payload,
        type,
        body: 'Alice replied to your message: hello',
        data: { ...payload.data, threadRootId },
        ordinaryMessageBody: 'Alice: hello',
      };
      await w.push(dm);
      assert.equal(w.shown.length, 1);
      assert.equal(w.shown[0][1].body, 'Alice: hello');
      const restarted = worker([], { dbFactory: w.dbFactory });
      await restarted.push(dm);
      assert.equal(restarted.shown.length, 0);
      await restarted.command({ type: 'CHAHUA_NOTIFY', payload });
      assert.equal(restarted.shown.length, 0);
    }
  }
});

test('development activates immediately without importing caching or intercepting fetch', async () => {
  const instance = worker([], { development: true });
  assert.deepEqual(instance.imports, []);
  assert.equal(instance.listeners.has('fetch'), false);
  await instance.lifecycle('install');
  await instance.lifecycle('activate');
  assert.equal(instance.skipped, true);
  assert.equal(instance.claimed, true);
});

test('development notifications retain deduplication and click navigation for warm and cold pages', async () => {
  const instance = worker([], { development: true });
  await instance.command({ type: 'CHAHUA_SESSION', uid: 42 });
  await instance.command({ type: 'CHAHUA_NOTIFY', uid: 42, payload });
  await instance.push(payload);
  assert.equal(instance.shown.length, 1);
  const notification = instance.shown[0][1];
  const messages = [];
  let focused = false;
  instance.clients.push({
    visibilityState: 'visible',
    focus: async () => {
      focused = true;
    },
    postMessage: (message) => messages.push(message),
  });
  assert.equal(await instance.click(notification.data), true);
  assert.equal(focused, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'NOTIFICATION_CLICK');
  assert.equal(messages[0].data.notification.data.messageId, payload.data.messageId);
  instance.clients.length = 0;
  await instance.click(notification.data);
  assert.equal(
    instance.opened[0],
    'https://chat.example/chats/chat/90071992547409931/thread/90071992547409932#msg=90071992547409933',
  );
});

test('observes fetch failures without changing responses or error identity', async () => {
  const response = { status: 200 };
  const failure = new TypeError('private network error');
  let receiver;
  const instance = worker([], {
    fetch: function (input) {
      receiver = this;
      return input === '/ok' ? Promise.resolve(response) : Promise.reject(failure);
    },
  });
  assert.equal(await instance.fetch('/ok'), response);
  assert.equal((await instance.diagnostics()).length, 0);
  await assert.rejects(instance.fetch('/failure'), (error) => error === failure);
  assert.equal(typeof receiver.addEventListener, 'function');
  const events = await instance.diagnostics();
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'fetch-rejected');
  assert.equal(events[0].details.errorName, 'TypeError');
  assert.equal(JSON.stringify(events).includes('private network error'), false);
});

test('leaves the imported worker in control of fetch and records its rejection before a synthesized 504', async () => {
  const failure = new TypeError('network');
  const instance = worker([], {
    fetch: async () => {
      throw failure;
    },
  });
  const response = await instance.dispatchFetch('/offline');
  assert.equal(response.status, 504);
  const events = await instance.diagnostics();
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'fetch-rejected');
  assert.equal(events[0].details.errorName, 'TypeError');
  assert.equal(events[0].details.status, undefined);
});

test('captures restricted fetch metadata and redacts secrets while preserving safe routes', async () => {
  const failure = new TypeError('only-if-cached requires same-origin');
  const instance = worker([], {
    fetch: async () => {
      throw failure;
    },
  });
  const request = {
    url: 'https://user:password@chat.example/%69nvite/settings/join/123456/chats/chat/98765/secret-name?jwt=private#message',
    method: 'GET',
    mode: 'cors',
    cache: 'only-if-cached',
    destination: 'document',
    headers: new Headers({ accept: 'text/html,application/xhtml+xml', authorization: 'secret' }),
  };
  await assert.rejects(instance.fetch(request), (error) => error === failure);
  const [entry] = await instance.diagnostics();
  assert.equal(entry.details.url, 'https://chat.example/invite/[redacted]/join/[redacted]/chats/chat/98765/[redacted]');
  assert.equal(entry.details.method, 'GET');
  assert.equal(entry.details.mode, 'cors');
  assert.equal(entry.details.cache, 'only-if-cached');
  assert.equal(entry.details.destination, 'document');
  assert.equal(entry.details.accept, 'text/html');
  for (const secret of [
    'user',
    'password',
    'settings',
    '123456',
    'secret-name',
    'jwt',
    'private',
    'message',
    'authorization',
  ])
    assert.equal(JSON.stringify(entry).includes(secret), false);
});

test('preserves safe API and compiled asset paths without exposing arbitrary segments', async () => {
  const instance = worker([], { fetch: async () => ({ status: 503 }) });
  await instance.fetch('/_api/ws');
  await instance.fetch('/main-ABCDEF12.js?token=private');
  await instance.fetch('/chunk-ZYXW9876.js');
  await instance.fetch('/styles-ABCDEF12.css');
  await instance.fetch('/profile/arbitrary-name');
  const events = await instance.diagnostics();
  assert.equal(events[0].details.url, 'https://chat.example/_api/ws');
  assert.equal(events[1].details.url, 'https://chat.example/main-ABCDEF12.js');
  assert.equal(events[2].details.url, 'https://chat.example/chunk-ZYXW9876.js');
  assert.equal(events[3].details.url, 'https://chat.example/styles-ABCDEF12.css');
  assert.equal(events[4].details.url, 'https://chat.example/profile/[redacted]');
  assert.equal(JSON.stringify(events).includes('private'), false);
  assert.equal(JSON.stringify(events).includes('arbitrary-name'), false);
});

test('persists bounded HTTP failures across restarts and coalesces repeats', async () => {
  let status = 400;
  const first = worker([], { fetch: async () => ({ status: status++ }) });
  for (let index = 0; index < 70; index++) await first.fetch(`/asset/${index}?private=value`);
  const events = await first.diagnostics();
  assert.equal(events.length, 60);
  assert.equal(events[0].details.status, 410);
  assert.equal(events[59].details.status, 469);
  assert.ok(new TextEncoder().encode(JSON.stringify(events)).length <= 24 * 1024);
  const next = worker([], { dbFactory: first.dbFactory, fetch: async () => ({ status: 503 }) });
  assert.equal((await next.diagnostics()).length, 60);
  await next.fetch('/same');
  await next.fetch('/same');
  const restored = await next.diagnostics();
  assert.equal(restored.length, 60);
  assert.equal(restored[59].event, 'fetch-http-error');
  assert.equal(restored[59].details.status, 503);
  assert.equal(restored[59].details.count, 2);
  assert.equal(typeof restored[59].at, 'number');
  assert.equal((await next.diagnostics('clear')).length, 0);
  assert.equal((await worker([], { dbFactory: first.dbFactory }).diagnostics()).length, 0);
});

test('keeps startup failures for the first identity and prevents old account requests restoring cleared data', async () => {
  const failure = new TypeError('network');
  let rejectOld;
  const first = worker([], {
    fetch: (url) =>
      url === '/old'
        ? new Promise((resolve, reject) => {
            rejectOld = reject;
          })
        : Promise.reject(failure),
  });
  await assert.rejects(first.fetch('/startup'));
  await first.command({ type: 'CHAHUA_SESSION', uid: 1 });
  assert.equal((await first.diagnostics()).length, 1);
  const oldRequest = first.fetch('/old');
  await first.command({ type: 'CHAHUA_SESSION', uid: 2 });
  rejectOld(failure);
  await assert.rejects(oldRequest, (error) => error === failure);
  assert.equal((await first.diagnostics()).length, 0);
  await assert.rejects(first.fetch('/new'));
  assert.equal((await first.diagnostics()).length, 1);
  await first.command({ type: 'CHAHUA_SESSION', uid: null });
  assert.equal((await first.diagnostics()).length, 0);
  assert.equal((await worker([], { dbFactory: first.dbFactory }).diagnostics()).length, 0);
});

test('clears a persisted previous account when the first session after restart differs', async () => {
  const first = worker([], { fetch: async () => ({ status: 503 }) });
  await first.command({ type: 'CHAHUA_SESSION', uid: 1 });
  await first.fetch('/failure');
  assert.equal((await first.diagnostics()).length, 1);
  const next = worker([], { dbFactory: first.dbFactory });
  await next.command({ type: 'CHAHUA_SESSION', uid: 2 });
  assert.equal((await next.diagnostics()).length, 0);
  assert.equal((await worker([], { dbFactory: first.dbFactory }).diagnostics()).length, 0);
});

test('retains bounded in-memory diagnostics if diagnostics storage is unavailable', async () => {
  const backing = new IDBFactory();
  const dbFactory = {
    open(name, version) {
      if (name === 'chahua-worker-diagnostics') throw new Error('storage unavailable');
      return backing.open(name, version);
    },
  };
  const instance = worker([], { dbFactory, fetch: async () => ({ status: 503 }) });
  await instance.fetch('/failure');
  assert.equal((await instance.diagnostics()).length, 1);
  assert.equal((await instance.diagnostics('clear')).length, 0);
});

test('does not expose persisted diagnostics to a different or unknown account after restart', async () => {
  const first = worker([], { fetch: async () => ({ status: 503 }) });
  await first.command({ type: 'CHAHUA_SESSION', uid: 1 });
  await first.fetch('/chats/chat/123');
  assert.equal((await first.diagnostics('snapshot', 2)).length, 0);
  const next = worker([], { dbFactory: first.dbFactory });
  assert.equal((await next.diagnostics()).length, 0);
  assert.equal((await next.diagnostics('snapshot', 1)).length, 1);
});

test('retains actual mixed-case build hashes without URL credentials or search values', async () => {
  const instance = worker([], { fetch: async () => ({ status: 503 }) });
  await instance.fetch('https://user:secret@chat.example/chunk-DxqKAYlM.js?token=secret#secret');
  const events = await instance.diagnostics();
  assert.equal(events[0].details.url, 'https://chat.example/chunk-DxqKAYlM.js');
  assert.equal(JSON.stringify(events).includes('secret'), false);
});
