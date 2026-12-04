import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeleteAccountPageController } from './delete-account-page.controller';

const TOKEN = `adt_${'a'.repeat(43)}`;
const read = (name: string) => readFileSync(join(__dirname, 'public', name), 'utf8');

describe('DeleteAccountPageController', () => {
  const controller = new DeleteAccountPageController();

  it('serves the page with its assets from the same origin, without inline script', () => {
    const html = controller.page();

    expect(html).toContain('<title>Delete your account - Success Budget</title>');
    expect(html).toContain('<script src="/delete-account/assets/delete-account.js" defer></script>');
    expect(html).toContain('<link rel="stylesheet" href="/delete-account/assets/delete-account.css">');
    const lower = html.toLowerCase();
    expect(lower.split('<script').length - 1).toBe(1);
    expect(lower).not.toMatch(/\son[a-z]+\s*=/);
    expect(lower).not.toContain('javascript:');
    expect(html.match(/<form [^>]*>/g)?.every((form) => form.includes('method="post"'))).toBe(true);
    expect(controller.code()).toBe(read('delete-account.js'));
    expect(controller.stylesheet()).toBe(read('delete-account.css'));
  });
});

interface FakeElement {
  id: string;
  hidden: boolean;
  value: string;
  checked: boolean;
  disabled: boolean;
  textContent: string;
  children: FakeElement[];
  listeners: Record<string, (event: { preventDefault: () => void }) => void>;
  addEventListener: (type: string, listener: (event: { preventDefault: () => void }) => void) => void;
  appendChild: (child: FakeElement) => void;
  querySelector: (selector: string) => FakeElement;
  querySelectorAll: (selector: string) => FakeElement[];
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

describe('delete-account.js', () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const originals = { document: globals.document, fetch: globals.fetch, setTimeout, clearTimeout };

  afterEach(() => Object.assign(globals, originals));

  function element(id: string): FakeElement {
    const self: FakeElement = {
      id,
      hidden: false,
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      children: [],
      listeners: {},
      addEventListener: (type, listener) => (self.listeners[type] = listener),
      appendChild: (child) => self.children.push(child),
      querySelector: () => ({ ...element('mode'), value: mode }),
      querySelectorAll: () => [],
    };

    Object.defineProperty(self, 'innerHTML', {
      set: () => {
        throw new Error('innerHTML is never set');
      },
    });

    return self;
  }

  let mode = 'seven_days';
  let elements: Record<string, FakeElement>;
  let calls: Call[];
  const el = (id: string) => (elements[id] ??= element(id));
  let replies: { status: number; body: unknown; headers?: Record<string, string> }[];

  function run() {
    elements = {};
    calls = [];
    const document = {
      getElementById: el,
      createElement: () => element('li'),
    };
    const fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      const reply = replies.shift()!;

      return Promise.resolve({
        ok: reply.status < 400,
        status: reply.status,
        headers: { get: (name: string) => reply.headers?.[name] ?? null },
        text: () => Promise.resolve(reply.body === undefined ? '' : JSON.stringify(reply.body)),
      });
    };

    // loaded as a module, not in a vm context, so coverage sees it
    Object.assign(globals, { document, fetch, setTimeout: () => 0, clearTimeout: () => undefined });
    jest.isolateModules(() => jest.requireActual('./public/delete-account.js'));
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const submit = async (id: string) => {
    el(id).listeners.submit({ preventDefault: () => undefined });
    await flush();
  };
  const visible = () =>
    ['sign-in', 'reset', 'active', 'pending', 'finalizing', 'deleted', 'cancelled'].filter((id) => !el(id).hidden);

  const status = (state: string, extra: object = {}) => ({
    state,
    server_time: '2026-12-03T10:00:00.000Z',
    requested_at: null,
    scheduled_for: null,
    deleted_at: null,
    can_cancel: state === 'pending',
    session_expires_at: '2026-12-03T10:15:00.000Z',
    impact: {
      deleted_spaces: [{ id: 1, name: '<img src=x onerror=alert(1)>', type: 'personal' }],
      kept_spaces: [
        {
          id: 2,
          name: 'Family',
          type: 'group',
          role: 'owner',
          member_count: 3,
          new_owner: { user_id: 5, name: 'Ann' },
        },
      ],
    },
    ...extra,
  });

  beforeEach(() => {
    mode = 'seven_days';
    replies = [];
    run();
  });

  it('signs in, shows the impact as text, schedules with the token in a header only, and cancels', async () => {
    expect(visible()).toEqual(['sign-in']);
    el('sign-in-email').value = ' user@example.com ';
    el('sign-in-password').value = ' secret 1 ';
    replies.push({ status: 201, body: { deletion_token: TOKEN, expires_at: 'x', status: status('active') } });

    await submit('sign-in-form');

    expect(calls[0]).toMatchObject({ url: '/api/v1/users/account-deletion/session', method: 'POST' });
    expect(JSON.parse(calls[0].body!)).toEqual({ email: 'user@example.com', password: ' secret 1 ' });
    expect(el('sign-in-password').value).toBe('');
    expect(visible()).toEqual(['active']);
    expect(el('deleted-spaces').children.map((item) => item.textContent)).toEqual(['<img src=x onerror=alert(1)>']);
    expect(el('kept-spaces').children[0].textContent).toBe('Family (2 other members), owned next by Ann');

    replies.push({
      status: 200,
      body: status('pending', { scheduled_for: '2026-12-10T10:00:00.000Z', requested_at: '2026-12-03T10:00:00.000Z' }),
    });
    await submit('request-form');

    expect(calls[1]).toMatchObject({ url: '/api/v1/users/account-deletion/request', method: 'POST' });
    expect(calls[1].headers['X-Account-Deletion-Token']).toBe(TOKEN);
    expect(JSON.parse(calls[1].body!)).toEqual({ mode: 'seven_days' });
    expect(visible()).toEqual(['pending']);
    expect(el('pending-deadline-utc').textContent).toBe('2026-12-10 10:00 UTC');

    replies.push({ status: 200, body: { access_token: 'eyJ.x.y', status: status('active') } });
    el('cancel').listeners.click({ preventDefault: () => undefined });
    await flush();

    expect(calls[2]).toMatchObject({ url: '/api/v1/users/account-deletion/cancel', method: 'POST' });
    expect(visible()).toEqual(['cancelled']);
    expect(calls.every((call) => !call.url.includes(TOKEN) && !call.url.includes('?'))).toBe(true);
  });

  it('deletes at once and forgets the token', async () => {
    mode = 'immediate';
    replies.push(
      { status: 201, body: { deletion_token: TOKEN, expires_at: 'x', status: status('active') } },
      { status: 200, body: status('deleted', { impact: null, deleted_at: '2026-12-03T10:00:01.000Z' }) },
    );

    await submit('sign-in-form');
    await submit('request-form');

    expect(JSON.parse(calls[1].body!)).toEqual({ mode: 'immediate' });
    expect(visible()).toEqual(['deleted']);
  });

  it('explains errors, with the wait from Retry-After, and returns to sign-in when the session ended', async () => {
    replies.push({ status: 429, body: { code: 'PASSWORD_ATTEMPTS_RATE_LIMITED' }, headers: { 'Retry-After': '125' } });
    await submit('sign-in-form');

    expect(el('error')).toMatchObject({ hidden: false, textContent: 'Too many attempts. Try again in 3 minutes.' });

    replies.push(
      { status: 201, body: { deletion_token: TOKEN, expires_at: 'x', status: status('active') } },
      { status: 403, body: { code: 'ACCOUNT_DELETION_SESSION_INVALID' } },
    );
    await submit('sign-in-form');
    await submit('request-form');

    expect(visible()).toEqual(['sign-in']);
    expect(el('error').textContent).toBe('Your sign-in on this page ended. Sign in again.');
  });

  it('resets a forgotten password through the reset routes', async () => {
    el('sign-in-email').value = 'user@example.com';
    el('forgot').listeners.click({ preventDefault: () => undefined });
    expect(visible()).toEqual(['reset']);
    replies.push(
      { status: 202, body: { message: 'sent', resend_after_seconds: 60 } },
      { status: 200, body: { reset_token: 'reset-token', expires_in_seconds: 600 } },
      { status: 204, body: undefined },
    );

    await submit('reset-request-form');
    el('reset-code').value = '042917';
    await submit('reset-verify-form');
    el('reset-password').value = 'new-secret-1';
    await submit('reset-complete-form');

    expect(calls.map((call) => [call.url, JSON.parse(call.body!)])).toEqual([
      ['/api/v1/users/password-reset/request', { email: 'user@example.com' }],
      ['/api/v1/users/password-reset/verify', { email: 'user@example.com', code: '042917' }],
      ['/api/v1/users/password-reset/complete', { reset_token: 'reset-token', password: 'new-secret-1' }],
    ]);
    expect(visible()).toEqual(['sign-in']);
    expect(el('info').hidden).toBe(false);
    expect(el('reset-password').value).toBe('');
  });
});
