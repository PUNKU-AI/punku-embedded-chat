import { test, expect, Page, Request } from '@playwright/test';
import { loadWidget } from './widget-helpers';

// cookieless="true": the widget keeps the chat in memory only. It never uses localStorage,
// sessionStorage, cookies or IndexedDB, and a reload starts a new chat with a new visitor token.

const PUBLIC_KEY = 'pk_' + 'c'.repeat(32);
const TOKEN = 'wt1.synthetic.cookieless';

const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(error.message));
});
test.afterEach(({ page }) => {
  expect(pageErrors.get(page)).toEqual([]);
});

async function mockBackend(page: Page) {
  const exchanges: Request[] = [];
  let answers = 0;
  await page.route('**/api/v1/widget/config?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ attributes: { window_title: 'Synthetic cookieless title' } }),
  }));
  await page.route('**/api/v1/widget/sessions', (route) => {
    exchanges.push(route.request());
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        token: TOKEN, session_id: 'ws1.synthetic.cookieless', expires_at: Math.floor(Date.now() / 1000) + 3600, expires_in: 3600,
      }),
    });
  });
  await page.route('**/api/v1/run/**', (route) => {
    answers += 1;
    const reply = [
      JSON.stringify({ event: 'add_message', data: { sender: 'Machine', text: `Synthetic answer ${answers}`, id: `synthetic-reply-${answers}` } }),
      JSON.stringify({ event: 'end', data: { result: { session_id: 'ws1.synthetic.cookieless' } } }),
      '',
    ].join('\n');
    return route.fulfill({ status: 200, contentType: 'application/x-ndjson', body: reply });
  });
  return exchanges;
}

async function send(page: Page, text: string) {
  await expect.poll(() => page.evaluate(() => {
    const root = window.__widgetRoots.get(document.querySelector('punku-chat')!)!;
    const field = root.querySelector<HTMLTextAreaElement>('.cl-input-element');
    if (root.activeElement !== field) field?.focus({ preventScroll: true });
    return root.activeElement === field;
  })).toBe(true);
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

function widgetText(page: Page) {
  return page.evaluate(() => {
    const root = window.__widgetRoots.get(document.querySelector('punku-chat')!)!;
    return root.textContent ?? '';
  });
}

function browserStorage(page: Page) {
  return page.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
    databases: typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).length : 0,
  }));
}

test('cookieless mode keeps the chat in memory and stores nothing in the browser', async ({ page }) => {
  const exchanges = await mockBackend(page);
  await loadWidget(page, {
    publishable_key: PUBLIC_KEY, cookieless: 'true', start_open: 'true', closed_widget_hint_show_once: 'true',
    unset: 'window_title',
  });

  await send(page, 'First question');
  await expect.poll(() => widgetText(page)).toContain('Synthetic answer 1');
  await send(page, 'Second question');
  await expect.poll(() => widgetText(page)).toContain('Synthetic answer 2');

  expect(await browserStorage(page)).toEqual({ local: 0, session: 0, cookie: '', databases: 0 });
  expect(await page.context().cookies()).toEqual([]);
  expect(exchanges).toHaveLength(1);

  // A reload starts an empty chat that asks for a new visitor token.
  await page.reload();
  await expect.poll(() => widgetText(page)).toContain('Synthetic cookieless title');
  expect(await widgetText(page)).not.toContain('First question');
  await send(page, 'Third question');
  await expect.poll(() => widgetText(page)).toContain('Synthetic answer 3');
  expect(exchanges).toHaveLength(2);
  expect(await browserStorage(page)).toEqual({ local: 0, session: 0, cookie: '', databases: 0 });
  expect(await page.context().cookies()).toEqual([]);
});

test('without cookieless the widget still stores the chat session', async ({ page }) => {
  await mockBackend(page);
  await loadWidget(page, { publishable_key: PUBLIC_KEY, start_open: 'true', unset: 'window_title' });

  await send(page, 'First question');
  await expect.poll(() => widgetText(page)).toContain('Synthetic answer 1');

  const keys = await page.evaluate(() => Object.keys(localStorage));
  expect(keys.some((key) => key.startsWith('punku-chat-session-'))).toBe(true);
});
