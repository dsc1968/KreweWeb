// HTTP-level regression tests for the editor roles. The database is mocked so
// these tests can never read or write real site data; they exercise the actual
// Express routers, JWT verification and authenticateToken middleware.
jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: jest.fn(async () => ({
      query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
      release: jest.fn(),
    })),
    end: jest.fn(),
  },
  JWT_SECRET: 'test-jwt-secret',
  REGISTRATION_CODE_TTL_MINUTES: 10,
  SMTP_HOST: '', SMTP_PORT: 587, SMTP_SECURE: false,
  SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '', SMTP_REPLY_TO: '',
  CONTACT_RECIPIENT: '', JOIN_REQUEST_RECIPIENTS: '',
  APPROVAL_EMAIL_SUBJECT: '', APPROVAL_EMAIL_BODY: '',
  DENIAL_EMAIL_SUBJECT: '', DENIAL_EMAIL_BODY: '',
  ensureContentTable: jest.fn(async () => {}),
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
const { primaryRole } = require('../utils/validation');
const app = require('../app');

let currentRoles = ['member'];

beforeAll(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  // authenticateToken re-reads roles from the DB on every request. Serve the
  // role set under test from the fake pool; everything else stays empty.
  pool.query.mockImplementation(async (sql) => {
    if (typeof sql === 'string' && sql.includes('FROM users WHERE id = $1')) {
      return { rowCount: 1, rows: [{ id: 7, role: primaryRole(currentRoles), roles: currentRoles }] };
    }
    return { rows: [], rowCount: 0 };
  });
});

afterAll(() => jest.restoreAllMocks());

function bearer(roles) {
  currentRoles = roles;
  const token = jwt.sign({ userId: 7, email: 'editor@example.com', role: primaryRole(roles), roles }, 'test-jwt-secret', { expiresIn: '1h' });
  return `Bearer ${token}`;
}

// A deliberately invalid file path: the source editor's guard passes and the
// handler then rejects the extension with 400 (no filesystem read/write).
const sourceEditor = (headers) => request(app).get('/api/admin/file-source?path=/not-allowed.php').set(headers);
const usersConsole = (headers) => request(app).get('/api/admin/users').set(headers);
const imageLibrary = (headers) => request(app).get('/api/admin/images').set(headers);
const albumCreate = (headers) => request(app).post('/api/admin/albums').set(headers).send({});
const shopProducts = (headers) => request(app).get('/api/admin/shop/products').set(headers);

describe('HTTP guard boundaries', () => {
  test('website_admin: source editor yes, user console no', async () => {
    const headers = { Authorization: bearer(['member', 'website_admin']) };
    expect((await sourceEditor(headers)).status).toBe(400);
    expect((await usersConsole(headers)).status).toBe(403);
  });

  test('picture_admin: album catalog yes, source editor and console no', async () => {
    const headers = { Authorization: bearer(['member', 'picture_admin']) };
    expect((await albumCreate(headers)).status).toBe(400);
    expect((await imageLibrary(headers)).status).toBe(200);
    expect((await sourceEditor(headers)).status).toBe(403);
    expect((await usersConsole(headers)).status).toBe(403);
  });

  test('plain member: all admin endpoints forbidden', async () => {
    const headers = { Authorization: bearer(['member']) };
    expect((await albumCreate(headers)).status).toBe(403);
    expect((await imageLibrary(headers)).status).toBe(403);
    expect((await sourceEditor(headers)).status).toBe(403);
    expect((await usersConsole(headers)).status).toBe(403);
  });

  test('full admin: everything still allowed', async () => {
    const headers = { Authorization: bearer(['admin']) };
    expect((await albumCreate(headers)).status).toBe(400);
    expect((await imageLibrary(headers)).status).toBe(200);
    expect((await sourceEditor(headers)).status).toBe(400);
    expect((await usersConsole(headers)).status).toBe(200);
  });

  test('website_admin + store_admin gains the store console as well', async () => {
    expect((await shopProducts({ Authorization: bearer(['member', 'website_admin']) })).status).toBe(403);
    expect((await shopProducts({ Authorization: bearer(['member', 'website_admin', 'store_admin']) })).status).not.toBe(403);
  });
});
