// Endpoint-level authorization tests for the two new capability roles.
//
// website_admin: everything the visual page editor can do, but NO access to
//                the user/config/backup/shop/float/finance consoles.
// picture_admin: ONLY photo albums / album images / the image library.
//
// A guard failure is checked against a real 403; a guard success is any other
// result (validation error, mock-query result, ...). Callers pass incomplete
// input to avoid doing real work past the guard.
//
// These tests must NEVER touch the live database: some handlers write state
// (e.g. the season reset) as soon as their role guard passes. The shared pg
// pool is mocked below; the lazy require() in utils/season.js sees this too.
jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: jest.fn(async () => ({
      query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
      release: jest.fn(),
    })),
    end: jest.fn(),
  },
  JWT_SECRET: 'test',
  REGISTRATION_CODE_TTL_MINUTES: 10,
  SMTP_HOST: '', SMTP_PORT: 587, SMTP_SECURE: false,
  SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '', SMTP_REPLY_TO: '',
  CONTACT_RECIPIENT: '', JOIN_REQUEST_RECIPIENTS: '',
  APPROVAL_EMAIL_SUBJECT: '', APPROVAL_EMAIL_BODY: '',
  DENIAL_EMAIL_SUBJECT: '', DENIAL_EMAIL_BODY: '',
  ensureContentTable: jest.fn(async () => {}),
}));

const { pool } = require('../config/db');
const { primaryRole, ALL_ROLES, CAPABILITY_ROLES, PICTURE_CATALOG_ROLES, ELEVATED_ROLES } = require('../utils/validation');
const { generateToken } = require('../controllers/authController');
const { authenticateToken } = require('../middlewares/auth');
const content = require('../controllers/contentController');
const albums = require('../controllers/albumsController');
const misc = require('../controllers/miscController');
const config = require('../controllers/configController');
const users = require('../controllers/usersController');
const backups = require('../controllers/backupController');
const shop = require('../controllers/shopController');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = payload; return this; },
  };
}

function reqFor(roles, extra = {}) {
  return {
    user: { userId: 42, role: primaryRole(roles), roles },
    body: {},
    query: {},
    params: {},
    ...extra,
  };
}

const PAGE_CONTENT_HANDLERS = [
  ['content: put', content.put__api_admin_content],
  ['content: delete', content.delete__api_admin_content],
  ['content: new', content.post__api_admin_content_new],
  ['content: move', content.put__api_admin_content_move],
  ['sections: create', content.post__api_admin_page_sections],
  ['sections: update', content.put__api_admin_page_sections__sectionId___d__],
  ['sections: delete', content.delete__api_admin_page_sections__sectionId___d__],
  ['sections: reorder', content.put__api_admin_page_sections_reorder],
  ['element overrides', content.put__api_admin_element_overrides],
  ['calendar: put', misc.put__api_admin_calendar_events],
  ['calendar: delete', misc.delete__api_admin_calendar_events],
];

const PICTURE_CATALOG_HANDLERS = [
  ['albums: create', albums.post__api_admin_albums],
  ['albums: update', albums.put__api_admin_albums__albumId___d__],
  ['albums: delete', albums.delete__api_admin_albums__albumId___d__],
  ['albums: reorder', albums.handleAlbumReorder],
  ['album images: add', albums.post__api_admin_albums__albumId___d___images],
  ['album images: update', albums.put__api_admin_albums__albumId___d___images__imageId___d__],
  ['album images: delete', albums.delete__api_admin_albums__albumId___d___images__imageId___d__],
  ['images: upload', misc.post__api_admin_upload_image],
];

const MODULE_HANDLERS = [
  ['users: list', users.get__api_admin_users],
  ['users: report', users.get__api_admin_users_report],
  ['users: pending', misc.get__api_pending_users],
  ['floats: list', users.get__api_admin_floats],
  ['payments: list', users.get__api_admin_payments],
  ['config: get', config.get__api_admin_config],
  ['config: theme', config.get__api_admin_theme_config],
  ['config: mfa', config.get__api_admin_mfa_config],
  ['config: season reset', config.post__api_admin_season_reset],
  ['backups: list', backups.get__api_admin_backups],
  ['shop: products', shop.get__api_admin_shop_products],
];

beforeAll(() => {
  // Handlers log ordinary post-guard failures; keep the test output clean.
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => jest.restoreAllMocks());

async function statusOf(handler, roles) {
  const res = makeRes();
  try {
    await handler(reqFor(roles), res);
  } catch (_err) {
    // A handler may throw on the fake pool's empty result; its guard already
    // passed, which is all this assertion cares about.
  }
  return res.statusCode;
}

describe('canonical role catalog', () => {
  test('new capabilities are known, additive and elevated for MFA', () => {
    expect(ALL_ROLES).toEqual(expect.arrayContaining(['website_admin', 'picture_admin']));
    expect(CAPABILITY_ROLES).toEqual(expect.arrayContaining(['website_admin', 'picture_admin']));
    expect(PICTURE_CATALOG_ROLES).toEqual(['picture_admin', 'website_admin']);
    expect(ELEVATED_ROLES).toEqual(expect.arrayContaining(['website_admin', 'picture_admin']));
  });

  test('primary role follows privilege order when capabilities are combined', () => {
    expect(primaryRole(['member', 'website_admin', 'store_admin'])).toBe('website_admin');
    expect(primaryRole(['member', 'picture_admin', 'store_admin'])).toBe('picture_admin');
    expect(primaryRole(['admin', 'website_admin'])).toBe('admin');
  });
});

describe('token + middleware role resolution', () => {
  beforeEach(() => {
    pool.query.mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
  });

  test('login-issued JWTs preserve the new capabilities', () => {
    const token = generateToken({ id: 7, email: 'editor@example.com', roles: ['member', 'website_admin', 'picture_admin'] });
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    expect(payload.role).toBe('website_admin');
    expect(payload.roles).toEqual(['member', 'picture_admin', 'website_admin']);
  });

  test('authenticateToken reads the fresh role set from the DB on every request', async () => {
    // Role changes take effect without re-login: the middleware resolves roles
    // from users.roles rather than trusting the (possibly stale) JWT payload.
    const token = generateToken({ id: 7, email: 'editor@example.com', role: 'member' });
    pool.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{ id: 7, role: 'picture_admin', roles: ['member', 'picture_admin', 'store_admin'] }],
    });
    const req = { headers: { authorization: `Bearer ${token}` } };
    let nextCalled = false;
    await authenticateToken(req, {}, () => { nextCalled = true; });
    expect(nextCalled).toBe(true);
    expect(req.user.roles).toEqual(['member', 'store_admin', 'picture_admin']);
    expect(req.user.role).toBe('picture_admin');
  });
});

describe('picture_admin', () => {
  test('can reach every picture catalog endpoint', async () => {
    for (const [label, handler] of PICTURE_CATALOG_HANDLERS) {
      const status = await statusOf(handler, ['member', 'picture_admin']);
      expect([label, status]).not.toEqual([label, 403]);
    }
  });

  test('cannot reach any page-content editor endpoint', async () => {
    for (const [, handler] of PAGE_CONTENT_HANDLERS) {
      expect(await statusOf(handler, ['member', 'picture_admin'])).toBe(403);
    }
  });

  test('cannot open the source code editor', async () => {
    expect(await statusOf(config.get__api_admin_file_source, ['member', 'picture_admin'])).toBe(403);
    expect(await statusOf(config.put__api_admin_file_source, ['member', 'picture_admin'])).toBe(403);
  });

  test('cannot reach other admin modules', async () => {
    for (const [, handler] of MODULE_HANDLERS) {
      expect(await statusOf(handler, ['member', 'picture_admin'])).toBe(403);
    }
  });
});

describe('website_admin', () => {
  test('can reach every page-content editor endpoint', async () => {
    for (const [label, handler] of PAGE_CONTENT_HANDLERS) {
      const status = await statusOf(handler, ['member', 'website_admin']);
      expect([label, status]).not.toEqual([label, 403]);
    }
  });

  test('can also reach picture catalogs and the source code editor', async () => {
    for (const [, handler] of PICTURE_CATALOG_HANDLERS) {
      expect(await statusOf(handler, ['member', 'website_admin'])).not.toBe(403);
    }
    expect(await statusOf(config.get__api_admin_file_source, ['member', 'website_admin'])).not.toBe(403);
    expect(await statusOf(config.put__api_admin_file_source, ['member', 'website_admin'])).not.toBe(403);
  });

  test('has NO access to other admin modules', async () => {
    for (const [label, handler] of MODULE_HANDLERS) {
      const status = await statusOf(handler, ['member', 'website_admin']);
      expect([label, status]).toEqual([label, 403]);
    }
  });

  test('gains a module only when its capability role is also assigned', async () => {
    expect(await statusOf(shop.get__api_admin_shop_products, ['member', 'website_admin'])).toBe(403);
    expect(await statusOf(shop.get__api_admin_shop_products, ['member', 'website_admin', 'store_admin'])).not.toBe(403);
  });
});

describe('unchanged role behavior', () => {
  test('a plain member has no editor or module access', async () => {
    const handlers = [...PAGE_CONTENT_HANDLERS, ...PICTURE_CATALOG_HANDLERS, ...MODULE_HANDLERS];
    for (const [, handler] of handlers) {
      expect(await statusOf(handler, ['member'])).toBe(403);
    }
  });

  test('a full admin retains access to all three groups', async () => {
    const handlers = [
      ...PAGE_CONTENT_HANDLERS,
      ...PICTURE_CATALOG_HANDLERS,
      ...MODULE_HANDLERS,
      ['file source: get', config.get__api_admin_file_source],
      ['file source: put', config.put__api_admin_file_source],
    ];
    for (const [, handler] of handlers) {
      expect(await statusOf(handler, ['admin'])).not.toBe(403);
    }
  });
});
