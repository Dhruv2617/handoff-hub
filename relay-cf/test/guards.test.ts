// Port of backend/tests/test_guards.py
import { describe, expect, it } from 'vitest';
import { RateLimiter, findSecrets } from '../src/guards.js';
import { FakeClock } from './helpers.js';

describe('find_secrets', () => {
  it('aws key', () => expect(findSecrets('key AKIAABCDEFGHIJKLMNOP')).toEqual(['aws_key']));
  it('private key', () => expect(findSecrets('-----BEGIN RSA PRIVATE KEY-----')).toEqual(['private_key']));
  it('openai style', () => expect(findSecrets('token sk-' + 'a'.repeat(20))).toEqual(['openai_style']));
  it('github token', () => expect(findSecrets('ghp_' + 'a'.repeat(36))).toEqual(['github_token']));
  it('slack token', () => expect(findSecrets('xoxb-1234567890')).toEqual(['slack_token']));
  it('env secret', () => expect(findSecrets('DATABASE_PASSWORD=hunter2hunter2')).toEqual(['env_secret']));
  it('normal api text is clean', () => expect(findSecrets('GET /api/recommendations?limit=10')).toEqual([]));

  it('env secret variants', () => {
    expect(findSecrets('export API_KEY=abcd1234efgh5678')).toEqual(['env_secret']);
    expect(findSecrets('db_password = hunter2hunter2')).toEqual(['env_secret']);
    expect(findSecrets('SECRET_TOKEN: abcd1234efgh5678')).toEqual(['env_secret']);
    expect(findSecrets('notes\r\nAPI_KEY=abcd1234efgh5678\r\nmore')).toEqual(['env_secret']);
  });

  it('real secrets without digits are still caught', () => {
    for (const text of [
      'PASSWORD=correcthorsebatterystaple',
      'JWT_SECRET=my-very-long-secret-string',
      'DB_PASSWORD=P@ssw0rd!2024xyz',
      '"apiKey": "abc123def456ghi789jkl",',
      'const API_KEY = "abc123def456ghi789";',
      'API_KEY=abcd1234efgh5678 # prod',
    ]) {
      expect(findSecrets(text), text).toEqual(['env_secret']);
    }
  });

  it('code that names a key is not flagged', () => {
    for (const text of [
      '    token = request.headers.get("Authorization")',
      '  apiKey: process.env.OPENAI_API_KEY,',
      'token_hash = hashlib.sha256(token.encode()).hexdigest()',
      'password: z.string().min(8),',
      'KEY_PREFIX = "handoff-hub-"',
      'SECRET_KEY = os.environ["SECRET_KEY"]',
      'task-sk-abcdefghijklmnopqrstuvwxyz',
      'TOKEN_URL = "https://oauth2.googleapis.com/token"',
      'apiKey: config.openai.apiKey,',
      'API_KEY=$OPENAI_API_KEY',
      'SECRET="${SECRET_FROM_VAULT}"',
    ]) {
      expect(findSecrets(text), text).toEqual([]);
    }
  });

  it('more token formats detected', () => {
    expect(findSecrets('github_pat_' + 'a1B2'.repeat(8))).toEqual(['github_pat']);
    expect(findSecrets('sk_live_' + 'a1B2c3D4e5')).toEqual(['stripe_key']);
    expect(findSecrets('sk_test_' + 'a1B2c3D4e5')).toEqual(['stripe_key']);
    expect(findSecrets('AIza' + 'a'.repeat(35))).toEqual(['google_api_key']);
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk';
    expect(findSecrets(jwt)).toEqual(['jwt']);
    expect(findSecrets('Authorization: Bearer abcdef0123456789abcdef')).toEqual(['bearer_token']);
  });

  it('prose is not flagged', () => {
    for (const text of [
      'Rotate the token every week and keep the password policy strict.',
      'The key: value pairs are listed below.',
      'Token: refreshes automatically when the session is renewed',
      'Use a Bearer token in the Authorization header',
      'Set the sk_live flag in the dashboard',
      'export the data to CSV before the migration',
      'eyJ is how base64 JSON begins',
    ]) {
      expect(findSecrets(text), text).toEqual([]);
    }
  });

  it('scans a maximum-size message quickly (free plan CPU budget)', () => {
    // 32000 chars of code-like lines and of one long line: must not blow up.
    const lines = 'const apiKeyName = config.get("x"); // note about a KEY and a TOKEN\n'.repeat(480);
    const long = 'TOKEN='.repeat(5000);
    const t0 = performance.now();
    findSecrets(lines);
    findSecrets(long);
    findSecrets('a'.repeat(32000));
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('RateLimiter', () => {
  it('21st send in an hour is limited', () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(20, clock.fn);
    for (let i = 0; i < 20; i++) expect(rl.hit('p')[0]).toBe(true);
    const [ok, retry] = rl.hit('p');
    expect(ok).toBe(false);
    expect(retry).not.toBeNull();
    clock.advance(3601);
    expect(rl.hit('p')[0]).toBe(true);
  });

  it('evicts idle keys', () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(5, clock.fn);
    rl.hit('a');
    clock.advance(3601);
    rl.hit('b');
    expect(rl.hits.has('a')).toBe(false);
    expect(rl.hits.has('b')).toBe(true);
  });

  it('refund undoes the latest hit', () => {
    const clock = new FakeClock();
    const rl = new RateLimiter(1, clock.fn);
    expect(rl.hit('p')[0]).toBe(true);
    rl.refund('p');
    expect(rl.hit('p')[0]).toBe(true);
    expect(rl.hit('p')[0]).toBe(false);
  });
});
