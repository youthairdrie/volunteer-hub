// Run with node --test tests/auth.test.js and Playwright. CHROME_PATH is optional.
// Fulfill the entire application in memory. No requests leave the browser.
const { chromium } = require('playwright');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../index.html'), 'utf8');
const base = 'http://localhost/volunteer-hub/';
const destination = 'https://youthairdrie.github.io/volunteer-hub/';
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME_PATH }); });
after(async () => { await browser?.close(); });

async function open(t, suffix = '', status = 200) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(3000);
  const calls = [], messages = [], errors = [];
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', async d => { messages.push(d.message()); await d.accept(); });
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (req.isNavigationRequest() && req.url().startsWith(base))
      return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname.startsWith('/auth/v1/')) {
      calls.push(req);
      if (!status) return route.abort();
      return route.fulfill({ status, json: status === 200 ? {} : { msg: 'private detail' } });
    }
    if (url.pathname.startsWith('/rest/')) return route.fulfill({ json: [] });
    return route.abort();
  });
  await page.goto(base + suffix);
  return { page, calls, messages };
}

for (const admin of [false, true]) {
  for (const status of [200, 429, 500, 0]) {
    test((admin ? 'Admin' : 'Forgot') + ' reset ' + (status || 'offline'), async t => {
      const { page, calls, messages } = await open(t, '', status);
      assert.ok(await page.isVisible('#landing-screen'));
      let result;
      if (admin) {
        await page.evaluate(() => sendResetEmailFor('test@example.test', 'Test'));
        result = messages.at(-1);
      } else {
        await page.evaluate(() => { showLogin(); showForgotPassword(); });
        await page.fill('#forgot-email', 'Test@example.test');
        await page.evaluate(() => sendPasswordReset());
        result = await page.textContent('#forgot-feedback');
      }
      assert.equal(calls.length, 1);
      const req = calls[0], url = new URL(req.url());
      assert.equal(req.method(), 'POST');
      assert.equal(url.pathname, '/auth/v1/recover');
      assert.deepEqual(url.searchParams.getAll('redirect_to'), [destination]);
      assert.deepEqual(req.postDataJSON(), { email: 'test@example.test' });
      assert.match(result, ({200:/accepted|inbox/, 429:/Too many/, 500:/Unable/, 0:/Network/})[status]);
      assert.doesNotMatch(result, /private detail/);
    });
  }
}

const callback = '#access_token=fake.test.value&refresh_token=discard&type=';
for (const type of ['invite', 'recovery']) {
  test(type + ' validates, saves once and returns to sign-in', async t => {
    const { page, calls } = await open(t, callback + type);
    assert.equal(page.url(), base);
    assert.equal(await page.textContent('#recovery-heading'), type === 'invite' ? 'Welcome! Set Your Password' : 'Set Your Password');
    assert.ok(!await page.isVisible('#login-screen'));
    assert.ok((await page.textContent('#recovery-subheading')).endsWith('Use at least 12 characters, including uppercase and lowercase letters. Numbers and special characters are optional.'));
    for (const weak of ['Example123!', 'example1234!', 'EXAMPLE1234!']) {
      await page.fill('#recovery-password', weak);
      await page.click('#recovery-submit-btn');
      assert.equal(await page.textContent('#recovery-error'), 'Please retry using a stronger password.');
    }
    await page.fill('#recovery-password', 'ExampleWords');
    await page.click('#recovery-submit-btn');
    assert.match(await page.textContent('#recovery-error'), /match/);
    assert.equal(calls.length, 0);
    await page.fill('#recovery-confirm', 'ExampleWords');
    await page.click('#recovery-submit-btn');
    await page.waitForSelector('#recovery-success-view');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method(), 'PUT');
    assert.equal(new URL(calls[0].url()).pathname, '/auth/v1/user');
    assert.equal(calls[0].headers().authorization, 'Bearer fake.test.value');
    assert.deepEqual(calls[0].postDataJSON(), { password: 'ExampleWords' });
    assert.equal(await page.evaluate(() => window._recoveryAccessToken), null);
    await page.click('#recovery-success-view button');
    await page.waitForSelector('#login-email-view');
  });
}

for (const suffix of ['#error=access_denied&error_code=otp_expired', '?error_description=already_used',
  '#type=invite', '#type=recovery&access_token=', '?code=unsupported', callback + 'invite&error=invalid']) {
  test('unusable callback ' + suffix, async t => {
    const { page, calls } = await open(t, suffix);
    assert.equal(page.url(), base);
    assert.ok(await page.isVisible('#link-error-view'));
    assert.ok(!await page.isVisible('#recovery-form-view'));
    assert.ok(!await page.isVisible('#login-screen'));
    await page.click('#link-error-view button:first-of-type');
    await page.waitForSelector('#login-forgot-view');
    assert.equal(calls.length, 0);
  });
}

test('reload during setup retains only a non-secret marker', async t => {
  const { page } = await open(t, '?lang=en' + callback + 'invite');
  assert.equal(page.url(), base + '?lang=en');
  assert.deepEqual(await page.evaluate(() => history.state), { passwordSetup: true });
  await page.reload();
  await page.waitForSelector('#link-error-view');
  const back = page.locator('#link-error-view .login-secondary');
  const bounds = await back.boundingBox();
  assert.ok(bounds.height >= 44);
  assert.equal(bounds.width, (await page.locator('#link-error-view .login-btn').boundingBox()).width);
  await back.click();
  await page.waitForSelector('#login-email-view');
});

test('session rejected while saving', async t => {
  const { page } = await open(t, callback + 'recovery', 401);
  for (const id of ['password', 'confirm']) await page.fill('#recovery-' + id, 'ExampleWords');
  await page.click('#recovery-submit-btn');
  await page.waitForSelector('#link-error-view');
  assert.equal(await page.inputValue('#recovery-password'), '');
  assert.equal(await page.evaluate(() => window._recoveryAccessToken), null);
});
