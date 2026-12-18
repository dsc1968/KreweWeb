// Backend tests for the multi-role authorization model that underpins the
// vendor/member feature. Run with:
//   npx jest@29 --rootDir backend --testEnvironment node backend/__tests__/roleAuthorization.test.js
const {
  normalizeRoleSet,
  primaryRole,
  rolesOf,
  reqHasRole,
  isAdmin,
  isShopManager,
  isFloatAdmin,
  isFinanceAdmin,
  isWebsiteAdmin,
  isPictureAdmin,
  canEditPageContent,
  canManagePictureCatalogs,
  isElevatedRoleName,
  ELEVATED_ROLES,
} = require('../utils/validation');

describe('normalizeRoleSet', () => {
  test('wraps a single legacy role string', () => {
    expect(normalizeRoleSet('member')).toEqual(['member']);
  });

  test('keeps a vendor base role with no additive capabilities', () => {
    expect(normalizeRoleSet(['vendor'])).toEqual(['vendor']);
  });

  test('adds capabilities only for a member base', () => {
    expect(normalizeRoleSet(['member', 'store_admin'])).toEqual(['member', 'store_admin']);
  });

  test('admin implies everything and never carries separate caps', () => {
    expect(normalizeRoleSet(['admin', 'store_admin'])).toEqual(['admin']);
  });

  test('a capability without an explicit member base still yields member', () => {
    expect(normalizeRoleSet(['store_admin'])).toEqual(['member', 'store_admin']);
  });

  test('disabled and guest are exclusive base statuses', () => {
    expect(normalizeRoleSet(['disabled'])).toEqual(['disabled']);
    expect(normalizeRoleSet(['guest'])).toEqual(['guest']);
  });

  test('unknown tokens are dropped and empty input falls back to member', () => {
    expect(normalizeRoleSet(['bogus', 'member'])).toEqual(['member']);
    expect(normalizeRoleSet([])).toEqual(['member']);
    expect(normalizeRoleSet('')).toEqual(['member']);
  });

  test('member + vendor coexist as a true dual role', () => {
    expect(normalizeRoleSet(['vendor', 'member'])).toEqual(['member', 'vendor']);
    expect(normalizeRoleSet(['member', 'vendor'])).toEqual(['member', 'vendor']);
  });

  test('a standalone vendor keeps the vendor base with no member', () => {
    expect(normalizeRoleSet(['vendor'])).toEqual(['vendor']);
  });
});

describe('primaryRole', () => {
  test('vendor is derived for a vendor role set', () => {
    expect(primaryRole(['vendor'])).toBe('vendor');
  });

  test('admin wins over capabilities', () => {
    expect(primaryRole(['member', 'store_admin', 'admin'])).toBe('admin');
  });

  test('a member with store_admin reports the capability as primary', () => {
    expect(primaryRole(['member', 'store_admin'])).toBe('store_admin');
  });

  test('empty / non-array input defaults to member', () => {
    expect(primaryRole([])).toBe('member');
    expect(primaryRole('')).toBe('member');
  });
});

describe('rolesOf', () => {
  test('prefers the roles array and falls back to legacy role', () => {
    expect(rolesOf({ user: { roles: ['member', 'store_admin'] } })).toEqual(['member', 'store_admin']);
    expect(rolesOf({ user: { role: 'vendor' } })).toEqual(['vendor']);
    expect(rolesOf({})).toEqual([]);
  });
});

describe('isAdmin', () => {
  test('true only for an admin role set', () => {
    expect(isAdmin({ user: { roles: ['admin'] } })).toBe(true);
    expect(isAdmin({ user: { roles: ['member', 'store_admin'] } })).toBe(false);
    expect(isAdmin({})).toBe(false);
  });
});

describe('isShopManager', () => {
  test('true for store_admin or full admin', () => {
    expect(isShopManager({ user: { roles: ['member', 'store_admin'] } })).toBe(true);
    expect(isShopManager({ user: { roles: ['admin'] } })).toBe(true);
    expect(isShopManager({ user: { roles: ['member'] } })).toBe(false);
    expect(isShopManager({})).toBe(false);
  });
});

describe('isFloatAdmin / isFinanceAdmin', () => {
  test('scoped capability roles plus admin', () => {
    expect(isFloatAdmin({ user: { roles: ['member', 'float_admin'] } })).toBe(true);
    expect(isFinanceAdmin({ user: { roles: ['member', 'finance_admin'] } })).toBe(true);
    expect(isFloatAdmin({ user: { roles: ['admin'] } })).toBe(true);
    expect(isFinanceAdmin({ user: { roles: ['member', 'store_admin'] } })).toBe(false);
  });
});

describe('reqHasRole', () => {
  test('admin satisfies any requested capability', () => {
    const req = { user: { roles: ['admin'] } };
    expect(reqHasRole(req, 'store_admin')).toBe(true);
    expect(reqHasRole(req, 'vendor')).toBe(true);
  });

  test('a plain member does not satisfy capabilities', () => {
    const req = { user: { roles: ['member'] } };
    expect(reqHasRole(req, 'store_admin')).toBe(false);
  });
});

describe('new editor role sets', () => {
  test('website_admin and picture_admin are recognized capabilities', () => {
    expect(normalizeRoleSet(['website_admin'])).toEqual(['member', 'website_admin']);
    expect(normalizeRoleSet(['picture_admin'])).toEqual(['member', 'picture_admin']);
    expect(normalizeRoleSet(['member', 'website_admin', 'picture_admin', 'store_admin']))
      .toEqual(['member', 'store_admin', 'picture_admin', 'website_admin']);
    expect(normalizeRoleSet(['guest', 'website_admin'])).toEqual(['guest']);
    expect(normalizeRoleSet(['admin', 'picture_admin'])).toEqual(['admin']);
  });

  test('primary role follows privilege order when capabilities combine', () => {
    expect(primaryRole(['member', 'website_admin', 'store_admin'])).toBe('website_admin');
    expect(primaryRole(['member', 'picture_admin', 'store_admin'])).toBe('picture_admin');
    expect(primaryRole(['admin', 'website_admin'])).toBe('admin');
  });
});

describe('editor role predicates', () => {
  const req = (roles) => ({ user: { roles } });

  test('isWebsiteAdmin / isPictureAdmin (admin satisfies both)', () => {
    expect(isWebsiteAdmin(req(['member', 'website_admin']))).toBe(true);
    expect(isPictureAdmin(req(['member', 'picture_admin']))).toBe(true);
    expect(isWebsiteAdmin(req(['member', 'picture_admin']))).toBe(false);
    expect(isPictureAdmin(req(['member', 'website_admin']))).toBe(false);
    expect(isWebsiteAdmin(req(['admin']))).toBe(true);
    expect(isPictureAdmin(req(['admin']))).toBe(true);
    expect(isWebsiteAdmin(req(['member']))).toBe(false);
    expect(isWebsiteAdmin({})).toBe(false);
  });

  test('only admin and website_admin may edit page content', () => {
    expect(canEditPageContent(req(['admin']))).toBe(true);
    expect(canEditPageContent(req(['member', 'website_admin']))).toBe(true);
    expect(canEditPageContent(req(['member', 'picture_admin']))).toBe(false);
    expect(canEditPageContent(req(['member', 'store_admin']))).toBe(false);
    expect(canEditPageContent(req(['member']))).toBe(false);
    expect(canEditPageContent({})).toBe(false);
  });

  test('picture_admin can manage catalogs but nothing broader', () => {
    expect(canManagePictureCatalogs(req(['admin']))).toBe(true);
    expect(canManagePictureCatalogs(req(['member', 'website_admin']))).toBe(true);
    expect(canManagePictureCatalogs(req(['member', 'picture_admin']))).toBe(true);
    expect(canManagePictureCatalogs(req(['member', 'store_admin']))).toBe(false);
    expect(canManagePictureCatalogs(req(['member']))).toBe(false);
    expect(canManagePictureCatalogs({})).toBe(false);
  });

  test('legacy single-role fallback still works', () => {
    expect(canEditPageContent({ user: { role: 'website_admin' } })).toBe(true);
    expect(canManagePictureCatalogs({ user: { role: 'picture_admin' } })).toBe(true);
  });
});

describe('MFA elevation', () => {
  test('editor capabilities require MFA in elevated-only modes', () => {
    expect(ELEVATED_ROLES).toEqual(expect.arrayContaining(['website_admin', 'picture_admin']));
    expect(isElevatedRoleName('website_admin')).toBe(true);
    expect(isElevatedRoleName('picture_admin')).toBe(true);
    expect(isElevatedRoleName('admin')).toBe(true);
    expect(isElevatedRoleName('member')).toBe(false);
    expect(isElevatedRoleName('guest')).toBe(false);
  });
});
