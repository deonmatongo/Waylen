import { describe, it, expect } from 'vitest';
import { testDatabaseUrlProblem } from '../../scripts/test-db-guard.mjs';

describe('test database migration guard', () => {
  it('accepts a plain local test database', () => {
    expect(testDatabaseUrlProblem('postgresql://u:p@localhost:5432/waylen_test')).toBeNull();
    expect(testDatabaseUrlProblem('postgresql://127.0.0.1/waylen_test?schema=public&sslmode=disable')).toBeNull();
    expect(testDatabaseUrlProblem('postgres://u@[::1]:5432/app_test?connection_limit=1&pgbouncer=true')).toBeNull();
  });

  it.each([
    ['?host= override', 'postgresql://u:p@localhost:1/waylen_test?host=bypass-check.invalid'],
    ['?hostaddr= override', 'postgresql://u:p@localhost/waylen_test?hostaddr=10.0.0.5'],
    ['upper-case HOST param', 'postgresql://localhost/waylen_test?HOST=prod.example.com'],
    ['unknown param', 'postgresql://localhost/waylen_test?options=-c%20search_path%3Dprod'],
    ['service file', 'postgresql://localhost/waylen_test?service=prod'],
    ['remote host', 'postgresql://u:p@db.example.com:5432/waylen_test'],
    ['multi-host list', 'postgresql://localhost,prod.example.com:5432/waylen_test'],
    ['socket path as host', 'postgresql://u@%2Fvar%2Frun%2Fpostgresql/waylen_test'],
    ['socket via empty host + param', 'postgresql://u@/waylen_test?host=/tmp'],
    ['non-test database name', 'postgresql://localhost:5432/waylen'],
    ['other scheme', 'mysql://localhost/waylen_test'],
    ['unset', undefined],
    ['garbage', 'not a url'],
  ])('refuses %s', (_label, url) => {
    expect(testDatabaseUrlProblem(url)).toMatch(/Refusing|not set|not a valid/);
  });
});
