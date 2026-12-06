import { describe, expect, test } from 'bun:test';
import fixture from '../src/auth/sso-v1.fixture.json';
import { createSsoToken, safeReturnPath, verifySsoToken } from '../src/auth/bcb-sso';
import { SESSION_COOKIE } from '../src/auth/session';
import { APEX_LOGIN_URL, createApp, STATE_COOKIE } from '../src/app';
import { createTestD1, createTestR2 } from './d1-sqlite';

const SECRET = 'uji-rahasia-sso-jatimetri-0123456789abcde';
const ORIGIN = 'https://jatimetri.belajarcarabelajar.com';
const NOW = new Date('2030-01-01T00:00:00Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const STATE = `${'a'.repeat(40)}-_9`;
const NONCE = 'BBBBBBBBBBBBBBBBBBBBBB';
const EMAIL = 'pembeli@contoh.id';

function setup(o: { secret?: string | undefined } = {}) {
  const DB = createTestD1();
  const R2 = createTestR2();
  let n = 0;
  const app = createApp({ now: () => NOW, random: (len) => new Uint8Array(len).fill(++n) });
  const env = { DB, REPORTS_BUCKET: R2, BCB_SSO_RAHASIA: 'secret' in o ? o.secret : SECRET };
  const reqAt = (url: string, init: RequestInit = {}) => app.request(url, init, env);
  const req = (path: string, init: RequestInit = {}) => reqAt(`${ORIGIN}${path}`, init);
  return { DB, R2, env, req, reqAt };
}

const cookieValue = (res: Response, name: string) =>
  res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;

async function token(o: { email?: string; nonce?: string; secret?: string; aud?: string } = {}) {
  return createSsoToken({ secret: o.secret ?? SECRET, aud: o.aud ?? 'jatimetri', email: o.email ?? EMAIL, nowSeconds: NOW_S, nonce: o.nonce ?? NONCE });
}

async function login(s: ReturnType<typeof setup>, o: { nonce?: string; next?: string } = {}) {
  const t = await token({ nonce: o.nonce });
  return s.req(`/masuk-bcb?t=${encodeURIComponent(t)}&next=${encodeURIComponent(o.next ?? '/profile')}&s=${STATE}`, {
    headers: { cookie: `${STATE_COOKIE}=${STATE}` },
  });
}

async function signedIn(s: ReturnType<typeof setup>) {
  const res = await login(s);
  const session = cookieValue(res, SESSION_COOKIE);
  expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return `${SESSION_COOKIE}=${session}`;
}

describe('bcb-sso contract', () => {
  test('accepts the shared v1 fixture from the bcb monorepo, byte for byte', async () => {
    const r = await verifySsoToken(fixture.token, { secret: fixture.rahasia, aud: fixture.aud, nowSeconds: fixture.sekarangDetik });
    expect(r).toEqual({ ok: true, email: fixture.email, exp: fixture.exp, nonce: fixture.nonce });
    expect(await createSsoToken({ secret: fixture.rahasia, aud: fixture.aud, email: fixture.email, nowSeconds: fixture.sekarangDetik, nonce: fixture.nonce })).toBe(fixture.token);
  });

  test('rejects another audience, a tampered signature, and expired or future tokens', async () => {
    const opts = { secret: fixture.rahasia, nowSeconds: fixture.sekarangDetik };
    expect(await verifySsoToken(fixture.token, { ...opts, aud: 'jatimetri' })).toEqual({ ok: false, reason: 'signature' });
    const tampered = fixture.token.slice(0, -1) + (fixture.token.endsWith('A') ? 'B' : 'A');
    expect((await verifySsoToken(tampered, { ...opts, aud: fixture.aud })).ok).toBe(false);
    expect(await verifySsoToken(fixture.token, { ...opts, aud: fixture.aud, nowSeconds: fixture.exp + 30 })).toEqual({ ok: false, reason: 'expired' });
    expect(await verifySsoToken(fixture.token, { ...opts, aud: fixture.aud, nowSeconds: fixture.exp - 181 })).toEqual({ ok: false, reason: 'future' });
  });

  test('safeReturnPath blocks open redirects', () => {
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', '/%2F%2Fevil.com', '/%252F%252Fevil.com', '']) {
      expect(safeReturnPath(bad, '/')).toBe('/');
    }
    expect(safeReturnPath('/dashboard?x=1', '/')).toBe('/dashboard?x=1');
  });
});

describe('/masuk-bcb/mulai', () => {
  test('sets a state cookie and redirects to the apex with next and s', async () => {
    const s = setup();
    const res = await s.req('/masuk-bcb/mulai?next=%2Fdashboard');
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe(APEX_LOGIN_URL);
    expect(loc.searchParams.get('next')).toBe('/dashboard');
    const state = cookieValue(res, STATE_COOKIE);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('s')).toBe(state);
    expect(res.headers.getSetCookie()[0]).toContain('HttpOnly; Secure; SameSite=Lax');
  });

  test('replaces an unsafe next with / and skips the apex when already signed in', async () => {
    const s = setup();
    expect(new URL((await s.req('/masuk-bcb/mulai?next=%2F%2Fevil.com')).headers.get('location')!).searchParams.get('next')).toBe('/');
    const cookie = await signedIn(s);
    const res = await s.req('/masuk-bcb/mulai?next=%2Fprofile', { headers: { cookie } });
    expect(res.headers.get('location')).toBe('/profile');
  });
});

describe('/masuk-bcb', () => {
  test('valid hand-off creates a session, clears state and redirects to next', async () => {
    const s = setup();
    const res = await login(s);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/profile');
    expect(cookieValue(res, STATE_COOKIE)).toBe('');
    expect(s.DB.raw.prepare('SELECT id, email FROM users').all()).toEqual([{ id: EMAIL, email: EMAIL }]);
    // Only the hash is stored.
    const row = s.DB.raw.prepare('SELECT id_hash, email FROM sessions').get() as { id_hash: string; email: string };
    expect(row.email).toBe(EMAIL);
    expect(row.id_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.id_hash).not.toBe(cookieValue(res, SESSION_COOKIE));
  });

  test('a token is single use (nonce burned)', async () => {
    const s = setup();
    expect((await login(s)).status).toBe(303);
    const replay = await login(s);
    expect(replay.status).toBe(400);
    expect(cookieValue(replay, SESSION_COOKIE)).toBeNull();
  });

  test('missing or mismatched state, bad signature, or other audience fail with the same 400', async () => {
    const s = setup();
    const t = await token({ nonce: 'CCCCCCCCCCCCCCCCCCCCCC' });
    const cases: [string, Record<string, string>][] = [
      [`/masuk-bcb?t=${t}&s=${STATE}`, {}],
      [`/masuk-bcb?t=${t}&s=${STATE}`, { cookie: `${STATE_COOKIE}=${'b'.repeat(43)}` }],
      [`/masuk-bcb?t=${await token({ secret: 'x'.repeat(40) })}&s=${STATE}`, { cookie: `${STATE_COOKIE}=${STATE}` }],
      [`/masuk-bcb?t=${await token({ aud: 'blender' })}&s=${STATE}`, { cookie: `${STATE_COOKIE}=${STATE}` }],
    ];
    const bodies = new Set<string>();
    for (const [path, headers] of cases) {
      const res = await s.req(path, { headers });
      expect(res.status).toBe(400);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
    expect(s.DB.raw.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });

  test('without a secret it answers 503 and never redirects', async () => {
    const s = setup({ secret: undefined });
    const res = await login(s);
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
  });

  test('unsafe next falls back to /', async () => {
    const s = setup();
    expect((await login(s, { next: 'https://evil.com' })).headers.get('location')).toBe('/');
  });
});

describe('API with session', () => {
  test('/api/me is 401 without a session and returns the email with one', async () => {
    const s = setup();
    expect((await s.req('/api/me')).status).toBe(401);
    expect((await s.req('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${'z'.repeat(43)}` } })).status).toBe(401);
    const cookie = await signedIn(s);
    const res = await s.req('/api/me', { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: EMAIL });
  });

  test('logout requires an allowed Origin, deletes the session and clears the cookie', async () => {
    const s = setup();
    const cookie = await signedIn(s);
    expect((await s.req('/api/logout', { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect((await s.req('/api/logout', { method: 'POST', headers: { cookie, origin: 'https://evil.com' } })).status).toBe(403);
    const res = await s.req('/api/logout', { method: 'POST', headers: { cookie, origin: ORIGIN } });
    expect(res.status).toBe(204);
    expect(cookieValue(res, SESSION_COOKIE)).toBe('');
    expect((await s.req('/api/me', { headers: { cookie } })).status).toBe(401);
  });

  test('state-changing calls from a foreign Origin are refused', async () => {
    const s = setup();
    const cookie = await signedIn(s);
    const res = await s.req('/api/save-attempt', { method: 'POST', headers: { cookie, origin: 'https://evil.com', 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(403);
  });

  test('save, list, upload PDF, delete one, then delete all Jatimetri data', async () => {
    const s = setup();
    const cookie = await signedIn(s);
    const h = { cookie, origin: ORIGIN };
    const save = async () => (await (await s.req('/api/save-attempt', {
      method: 'POST', headers: { ...h, 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'adult', dominancePattern: 'Creative Maker', radarData: [], tendencies: [] }),
    })).json()) as { assessmentId: string };
    const a = await save();
    const b = await save();

    const list = (await (await s.req('/api/reports', { headers: h })).json()) as { reports: { id: string; user_id: string }[] };
    expect(list.reports.map((r) => r.user_id)).toEqual([EMAIL, EMAIL]);

    const upload = (id: string) => {
      const fd = new FormData();
      fd.append('file', new File([new Uint8Array([37, 80, 68, 70, 45])], 'report.pdf'));
      fd.append('assessmentId', id);
      return s.req('/api/upload-pdf', { method: 'POST', headers: h, body: fd });
    };
    expect((await upload(a.assessmentId)).status).toBe(200);
    expect((await upload(b.assessmentId)).status).toBe(200);
    expect((await upload('00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await upload('../x')).status).toBe(400);
    expect([...s.R2.objects.keys()].sort()).toEqual([`reports/${a.assessmentId}.pdf`, `reports/${b.assessmentId}.pdf`].sort());

    expect((await s.req(`/api/assessments/${a.assessmentId}`, { method: 'DELETE', headers: h })).status).toBe(200);
    expect(s.R2.objects.has(`reports/${a.assessmentId}.pdf`)).toBe(false);
    expect(s.R2.objects.has(`reports/${b.assessmentId}.pdf`)).toBe(true);

    const del = await s.req('/api/account', { method: 'DELETE', headers: h });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ success: true });
    expect(cookieValue(del, SESSION_COOKIE)).toBe('');
    expect(s.R2.objects.size).toBe(0);
    expect(s.DB.raw.prepare('SELECT COUNT(*) AS n FROM assessments').get()).toEqual({ n: 0 });
    expect(s.DB.raw.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    expect((await s.req('/api/me', { headers: { cookie } })).status).toBe(401);
  });

  // A real Cloudflare edge request always carries the client's public IP.
  const edge = { 'cf-connecting-ip': '203.0.113.7' };

  test('in production, localhost Origins get no CORS header', async () => {
    const s = setup();
    const cookie = await signedIn(s);
    for (const origin of ['http://localhost:5173', 'http://localhost:4173']) {
      const me = await s.req('/api/me', { headers: { ...edge, cookie, origin } });
      expect(me.headers.get('access-control-allow-origin')).toBeNull();
      const preflight = await s.req('/api/logout', { method: 'OPTIONS', headers: { ...edge, origin, 'access-control-request-method': 'POST' } });
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  test('in production, localhost Origins cannot mutate or log out', async () => {
    const s = setup();
    const cookie = await signedIn(s);
    for (const origin of ['http://localhost:5173', 'http://localhost:4173']) {
      const save = await s.req('/api/save-attempt', { method: 'POST', headers: { ...edge, cookie, origin, 'content-type': 'application/json' }, body: '{}' });
      expect(save.status).toBe(403);
      expect((await s.req('/api/logout', { method: 'POST', headers: { ...edge, cookie, origin } })).status).toBe(403);
    }
    expect((await s.req('/api/me', { headers: { cookie } })).status).toBe(200);
  });

  test('in production, the production Origin keeps its CORS header', async () => {
    const s = setup();
    const res = await s.req('/api/me', { headers: { 'cf-connecting-ip': '203.0.113.7', origin: ORIGIN } });
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  test('a Worker on localhost accepts the Vite dev origin for CORS and logout', async () => {
    const s = setup();
    const cookie = await signedIn(s);
    const origin = 'http://localhost:5173';
    const me = await s.reqAt('http://localhost:8787/api/me', { headers: { cookie, origin } });
    expect(me.headers.get('access-control-allow-origin')).toBe(origin);
    expect((await s.reqAt('http://localhost:8787/api/logout', { method: 'POST', headers: { cookie, origin } })).status).toBe(204);
  });

  // wrangler dev rewrites request.url to the first route's host and sets CF-Connecting-IP from the socket.
  test('under wrangler dev (route host, loopback client IP) the Vite origins are accepted', async () => {
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const s = setup();
      const cookie = await signedIn(s);
      const origin = 'http://localhost:5173';
      const local = { 'cf-connecting-ip': ip, cookie, origin };
      expect((await s.req('/api/me', { headers: local })).headers.get('access-control-allow-origin')).toBe(origin);
      expect((await s.req('/api/logout', { method: 'POST', headers: local })).status).toBe(204);
    }
  });

  test("a user cannot delete someone else's assessment", async () => {
    const s = setup();
    s.DB.raw.prepare("INSERT INTO users (id) VALUES ('lain@contoh.id')").run();
    s.DB.raw.prepare("INSERT INTO assessments (id, user_id, stage) VALUES ('11111111-1111-4111-8111-111111111111', 'lain@contoh.id', 'adult')").run();
    const cookie = await signedIn(s);
    const res = await s.req('/api/assessments/11111111-1111-4111-8111-111111111111', { method: 'DELETE', headers: { cookie, origin: ORIGIN } });
    expect(res.status).toBe(404);
    expect(s.DB.raw.prepare('SELECT COUNT(*) AS n FROM assessments').get()).toEqual({ n: 1 });
  });
});

describe('audit-1109 Worker API limits', () => {
  const PDF_HEAD = [37, 80, 68, 70, 45]; // %PDF-

  async function session() {
    const s = setup();
    const cookie = await signedIn(s);
    const h = { cookie, origin: ORIGIN };
    const post = (body: string) =>
      s.req('/api/save-attempt', { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body });
    const upload = (id: string, parts: BlobPart[]) => {
      const fd = new FormData();
      fd.append('file', new File(parts, 'report.pdf'));
      fd.append('assessmentId', id);
      return s.req('/api/upload-pdf', { method: 'POST', headers: h, body: fd });
    };
    const seed = (n: number) => {
      const insert = s.DB.raw.prepare('INSERT INTO assessments (id, user_id, stage, created_at) VALUES (?, ?, ?, ?)');
      for (let i = 0; i < n; i++) insert.run(`seed-${i}`, EMAIL, 'adult', 1000 + i);
    };
    const count = (table: string) => (s.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    return { s, cookie, h, post, upload, seed, count };
  }

  const valid = { stage: 'adult', dominancePattern: 'Creative Maker', radarData: [], tendencies: [] };

  test('save-attempt answers 413 to a 100 KB body and stores nothing', async () => {
    const t = await session();
    const res = await t.post(JSON.stringify({ ...valid, answers: { note: 'x'.repeat(100 * 1024) } }));
    expect(res.status).toBe(413);
    expect(typeof ((await res.json()) as { error: unknown }).error).toBe('string');
    expect(t.count('assessments')).toBe(0);
  });

  test('save-attempt answers 400 to broken JSON', async () => {
    const t = await session();
    const res = await t.post('{"stage": "adult"');
    expect(res.status).toBe(400);
    expect(typeof ((await res.json()) as { error: unknown }).error).toBe('string');
  });

  test('save-attempt answers 400 to wrong field types or sizes', async () => {
    const t = await session();
    const bad: unknown[] = [
      { ...valid, stage: { a: 1 } },
      { ...valid, stage: 'senior' },
      { ...valid, dominancePattern: 'x'.repeat(121) },
      { ...valid, dominancePattern: 7 },
      { ...valid, radarData: 'not an array' },
      { ...valid, radarData: [1, 2, 3, 4, 5, 6, 7] },
      { ...valid, tendencies: [1, 2, 3, 4] },
      { ...valid, tendencies: {} },
      null,
      [],
    ];
    for (const body of bad) {
      const res = await t.post(JSON.stringify(body));
      expect([JSON.stringify(body).slice(0, 60), res.status]).toEqual([JSON.stringify(body).slice(0, 60), 400]);
    }
    expect(t.count('assessments')).toBe(0);
  });

  test('save-attempt accepts the full body the dashboard sends, ignoring answers', async () => {
    const t = await session();
    const answers: Record<string, unknown> = { name: 'Budi Santoso', note: 'catatan bebas '.repeat(40) };
    for (let i = 1; i <= 42; i++) answers[`q${i}`] = (i % 5) + 1;
    const body = {
      stage: 'teenager',
      answers,
      dominancePattern: 'Analytical Strategist Plus',
      radarData: ['A', 'B', 'C', 'D', 'E', 'F'].map((subject, i) => ({ subject, A: 40 + i * 10, fullMark: 100 })),
      tendencies: [1, 2, 3].map((i) => ({ title: `Kecenderungan ${i}`, description: 'd'.repeat(120) })),
    };
    const res = await t.post(JSON.stringify(body));
    expect(res.status).toBe(200);
    const row = t.s.DB.raw.prepare('SELECT stage, dominance_pattern, radar_data, tendencies FROM assessments').get() as Record<string, string>;
    expect(row.stage).toBe('teenager');
    expect(row.dominance_pattern).toBe('Analytical Strategist Plus');
    expect(JSON.parse(row.radar_data)).toEqual(body.radarData);
    expect(JSON.parse(row.tendencies)).toEqual(body.tendencies);
  });

  test('save-attempt stores attempt 200 and answers 429 to attempt 201', async () => {
    const t = await session();
    t.seed(199);
    expect((await t.post(JSON.stringify(valid))).status).toBe(200);
    const res = await t.post(JSON.stringify(valid));
    expect(res.status).toBe(429);
    expect(typeof ((await res.json()) as { error: unknown }).error).toBe('string');
    expect(t.count('assessments')).toBe(200);
  });

  test('upload-pdf answers 413 to a 6 MB file and 400 to a text file, before R2', async () => {
    const t = await session();
    const { assessmentId } = (await (await t.post(JSON.stringify(valid))).json()) as { assessmentId: string };
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(PDF_HEAD);
    expect((await t.upload(assessmentId, [big])).status).toBe(413);
    expect((await t.upload(assessmentId, ['hello, not a pdf'])).status).toBe(400);
    expect((await t.upload(assessmentId, [new Uint8Array([37, 80, 68, 70])])).status).toBe(400);
    expect(t.s.R2.objects.size).toBe(0);
    expect((await t.upload(assessmentId, [new Uint8Array([...PDF_HEAD, 49, 46, 55])])).status).toBe(200);
    expect(t.s.R2.objects.size).toBe(1);
  });

  test('reports returns the newest 200 of 205 rows', async () => {
    const t = await session();
    t.seed(205);
    const res = await t.s.req('/api/reports', { headers: t.h });
    const { reports } = (await res.json()) as { reports: { id: string }[] };
    expect(reports.length).toBe(200);
    expect(reports[0].id).toBe('seed-204');
    expect(reports[199].id).toBe('seed-5');
  });

  test('account delete ends the sessions before it touches R2 and leaves no rows', async () => {
    const t = await session();
    await t.post(JSON.stringify(valid));
    const list = t.s.R2.list.bind(t.s.R2);
    const remove = t.s.R2.delete.bind(t.s.R2);
    let sessionsAtFirstR2Call: number | null = null;
    t.s.R2.list = async (o) => {
      sessionsAtFirstR2Call ??= t.count('sessions');
      return list(o);
    };
    t.s.R2.delete = async (keys) => {
      sessionsAtFirstR2Call ??= t.count('sessions');
      return remove(keys);
    };
    const del = await t.s.req('/api/account', { method: 'DELETE', headers: t.h });
    expect(del.status).toBe(200);
    expect(sessionsAtFirstR2Call).toBe(0);
    expect((await t.s.req('/api/me', { headers: { cookie: t.cookie } })).status).toBe(401);
    for (const table of ['assessments', 'users', 'sessions']) expect([table, t.count(table)]).toEqual([table, 0]);
  });

  test('account delete follows the R2 list cursor past 1000 legacy objects and spares other users', async () => {
    const t = await session();
    // Legacy orphans without D1 rows, so only the prefix listing can find them.
    for (let i = 0; i < 1001; i++) t.s.R2.objects.set(`${EMAIL}/legacy-${i}.pdf`, new ArrayBuffer(1));
    t.s.R2.objects.set('lain@contoh.id/x.pdf', new ArrayBuffer(1));
    const del = await t.s.req('/api/account', { method: 'DELETE', headers: t.h });
    expect(del.status).toBe(200);
    expect([...t.s.R2.objects.keys()]).toEqual(['lain@contoh.id/x.pdf']);
  });
});

// R2 keys must not contain the account email (CWE-200: the bucket would leak emails if ever served
// publicly). New objects live at reports/<assessmentId>.pdf; objects written before 2026-12-06 sit at
// <email>/<assessmentId>.pdf and must still be found by every delete path.
describe('R2 report keys without the email', () => {
  const OTHER = 'lain@contoh.id';
  const pdf = () => new Uint8Array([37, 80, 68, 70, 45]).buffer;

  async function session() {
    const s = setup();
    const cookie = await signedIn(s);
    const h = { cookie, origin: ORIGIN };
    const save = async () => ((await (await s.req('/api/save-attempt', {
      method: 'POST', headers: { ...h, 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'adult', dominancePattern: 'Creative Maker', radarData: [], tendencies: [] }),
    })).json()) as { assessmentId: string }).assessmentId;
    const upload = (id: string) => {
      const fd = new FormData();
      fd.append('file', new File([pdf()], 'report.pdf'));
      fd.append('assessmentId', id);
      return s.req('/api/upload-pdf', { method: 'POST', headers: h, body: fd });
    };
    const keys = () => [...s.R2.objects.keys()].sort();
    return { s, h, save, upload, keys };
  }

  test('upload stores the PDF under reports/<assessmentId>.pdf, with no email in any key', async () => {
    const t = await session();
    const id = await t.save();
    expect((await t.upload(id)).status).toBe(200);
    expect(t.keys()).toEqual([`reports/${id}.pdf`]);
    for (const key of t.keys()) {
      expect(key).not.toContain(EMAIL);
      expect(key).not.toContain('@');
    }
  });

  test('re-uploading an assessment that has a legacy email-keyed PDF removes the legacy copy', async () => {
    const t = await session();
    const id = await t.save();
    t.s.R2.objects.set(`${EMAIL}/${id}.pdf`, pdf());
    expect((await t.upload(id)).status).toBe(200);
    expect(t.keys()).toEqual([`reports/${id}.pdf`]);
  });

  test('deleting one assessment removes both its new-layout and its legacy PDF', async () => {
    const t = await session();
    const a = await t.save();
    const b = await t.save();
    t.s.R2.objects.set(`reports/${a}.pdf`, pdf());
    t.s.R2.objects.set(`${EMAIL}/${a}.pdf`, pdf());
    t.s.R2.objects.set(`${EMAIL}/${b}.pdf`, pdf());
    expect((await t.s.req(`/api/assessments/${a}`, { method: 'DELETE', headers: t.h })).status).toBe(200);
    expect(t.keys()).toEqual([`${EMAIL}/${b}.pdf`]);
  });

  test('when the R2 delete fails, the assessment row stays so the delete can be retried', async () => {
    const t = await session();
    const a = await t.save();
    expect((await t.upload(a)).status).toBe(200);
    t.s.R2.delete = async () => { throw new Error('R2 unavailable'); };
    expect((await t.s.req(`/api/assessments/${a}`, { method: 'DELETE', headers: t.h })).status).toBe(500);
    expect(t.s.DB.raw.prepare('SELECT id FROM assessments').all()).toEqual([{ id: a }]);
  });

  test('account delete removes new-layout PDFs, legacy PDFs and legacy orphans, and nobody else\'s', async () => {
    const t = await session();
    const a = await t.save();
    const b = await t.save();
    t.s.R2.objects.set(`reports/${a}.pdf`, pdf());
    t.s.R2.objects.set(`${EMAIL}/${b}.pdf`, pdf());
    t.s.R2.objects.set(`${EMAIL}/99999999-9999-4999-8999-999999999999.pdf`, pdf()); // legacy orphan, no row
    // Another user's objects, both layouts.
    t.s.DB.raw.prepare('INSERT INTO users (id) VALUES (?)').run(OTHER);
    t.s.DB.raw.prepare("INSERT INTO assessments (id, user_id, stage) VALUES ('11111111-1111-4111-8111-111111111111', ?, 'adult')").run(OTHER);
    t.s.R2.objects.set('reports/11111111-1111-4111-8111-111111111111.pdf', pdf());
    t.s.R2.objects.set(`${OTHER}/22222222-2222-4222-8222-222222222222.pdf`, pdf());

    const del = await t.s.req('/api/account', { method: 'DELETE', headers: t.h });
    expect(del.status).toBe(200);
    expect(t.keys()).toEqual([`${OTHER}/22222222-2222-4222-8222-222222222222.pdf`, 'reports/11111111-1111-4111-8111-111111111111.pdf']);
  });

  test('account delete removes the PDFs of more than 1000 assessments', async () => {
    const t = await session();
    const insert = t.s.DB.raw.prepare('INSERT INTO assessments (id, user_id, stage, created_at) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 1001; i++) {
      const id = `seed-${i}`;
      insert.run(id, EMAIL, 'adult', 1000 + i);
      t.s.R2.objects.set(`reports/${id}.pdf`, pdf());
    }
    const del = await t.s.req('/api/account', { method: 'DELETE', headers: t.h });
    expect(del.status).toBe(200);
    expect(t.s.R2.objects.size).toBe(0);
  });

  test('upload answers 200 and keeps the new PDF when removing the legacy copy fails', async () => {
    const t = await session();
    const id = await t.save();
    t.s.R2.delete = async () => { throw new Error('R2 unavailable'); };
    const res = await t.upload(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(t.s.R2.objects.has(`reports/${id}.pdf`)).toBe(true);
  });

  test('upload answers 500 when storing the PDF fails', async () => {
    const t = await session();
    const id = await t.save();
    t.s.R2.put = async () => { throw new Error('R2 unavailable'); };
    expect((await t.upload(id)).status).toBe(500);
    expect(t.keys()).toEqual([]);
  });
});
