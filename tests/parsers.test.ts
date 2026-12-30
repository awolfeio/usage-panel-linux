import { describe, expect, it } from 'vitest';
import { WindowKind } from '../src/core/models';
import { ClaudeParser } from '../src/core/providers/claudeProvider';
import { CodexParser } from '../src/core/providers/codexProvider';
import { CursorParser } from '../src/core/providers/cursorProvider';
import { GoogleParser } from '../src/core/providers/googleProvider';
import { createTestJwt } from './helpers';

describe('ClaudeParser', () => {
  it('prefers chat org and resolves Max 5x plan', () => {
    const orgs = [
      { uuid: 'api-org', name: 'API', capabilities: ['api'] },
      {
        uuid: 'chat-org',
        name: 'Personal',
        capabilities: ['chat', 'claude_max'],
        rate_limit_tier: 'default_claude_max_5x',
      },
    ];
    expect(ClaudeParser.pickOrganization(orgs)).toEqual({
      uuid: 'chat-org',
      name: 'Personal',
      plan: 'Max 5x',
    });
  });

  it('maps present windows and skips nulls', () => {
    const windows = ClaudeParser.parseUsage({
      five_hour: { utilization: 42.5, resets_at: '2026-10-23T03:00:00+00:00' },
      seven_day: { utilization: 18, resets_at: '2026-10-27T00:00:00Z' },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: 7, resets_at: null },
    })!;

    expect(windows.map((w) => w.label)).toEqual(['5-hour', 'Weekly', 'Weekly (Sonnet)']);
    expect(windows[0].usedPercent).toBe(42.5);
    expect(windows[0].resetsAt).toBe('2026-10-23T03:00:00.000Z');
    expect(windows[2].resetsAt).toBeNull();
  });

  it('returns null for unknown shape', () => {
    expect(ClaudeParser.parseUsage({ something_else: 1 })).toBeNull();
  });

  it('handles live Claude usage shape', () => {
    const windows = ClaudeParser.parseUsage({
      five_hour: { utilization: 12.0, resets_at: '2026-10-23T18:20:00.027442+00:00' },
      seven_day: { utilization: 19.0, resets_at: '2026-10-28T07:00:00.027458+00:00' },
      seven_day_opus: null,
      extra_usage: { is_enabled: false },
    })!;
    expect(windows.map((w) => w.label)).toEqual(['5-hour', 'Weekly']);
    expect(windows.map((w) => w.kind)).toEqual([WindowKind.FiveHour, WindowKind.Weekly]);
    expect(windows.map((w) => w.usedPercent)).toEqual([12, 19]);
  });
});

describe('CodexParser', () => {
  const nowMs = Date.parse('2026-10-22T12:00:00Z');

  it('maps primary and secondary windows', () => {
    const usage = CodexParser.parseUsage(
      {
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 31, limit_window_seconds: 18000, reset_after_seconds: 3600 },
          secondary_window: { used_percent: 64.2, limit_window_seconds: 604800, reset_at: 1793000000 },
        },
      },
      nowMs,
    )!;

    expect(usage.plan).toBe('plus');
    expect(usage.windows.map((w) => w.label)).toEqual(['5-hour', 'Weekly']);
    expect(usage.windows[0].resetsAt).toBe(new Date(nowMs + 3600_000).toISOString());
    expect(usage.windows[1].resetsAt).toBe(new Date(1793000000 * 1000).toISOString());
    expect(usage.windows[1].usedPercent).toBe(64.2);
  });

  it('falls back to positional labels and returns null without windows', () => {
    const usage = CodexParser.parseUsage(
      { rate_limit: { primary_window: { used_percent: 1 }, secondary_window: { used_percent: 2 } } },
      nowMs,
    )!;
    expect(usage.windows.map((w) => w.label)).toEqual(['5-hour', 'Weekly']);
    expect(CodexParser.parseUsage({ rate_limit: null }, nowMs)).toBeNull();
  });

  it('parses auth.json tokens and id_token claims, rejecting API-key login', () => {
    const idToken = createTestJwt({
      email: 'dev@example.com',
      'https://api.openai.com/auth': {
        chatgpt_plan_type: 'pro',
        chatgpt_account_id: 'acct-from-claim',
      },
    });
    expect(
      CodexParser.parseAuthFile({
        OPENAI_API_KEY: null,
        tokens: { access_token: 'at', id_token: idToken, account_id: 'acct-1' },
      }),
    ).toEqual({
      accessToken: 'at',
      accountId: 'acct-1',
      email: 'dev@example.com',
      plan: 'pro',
    });

    expect(CodexParser.parseAuthFile({ OPENAI_API_KEY: 'sk-test', tokens: null })).toBeNull();
  });

  it('parses web session response', () => {
    expect(
      CodexParser.parseWebSession({
        accessToken: 'web-at',
        user: { email: 'web@example.com' },
        account: { id: 'acct-2', planType: 'plus' },
      }),
    ).toEqual({
      accessToken: 'web-at',
      accountId: 'acct-2',
      email: 'web@example.com',
      plan: 'plus',
    });
  });
});

describe('CursorParser', () => {
  it('builds WorkosCursorSessionToken from user id after last pipe', () => {
    const jwt = createTestJwt({ sub: 'auth0|user_01ABC' });
    expect(CursorParser.sessionCookieValue(jwt)).toBe(`user_01ABC%3A%3A${jwt}`);
  });

  it('maps included plan, API models, and on-demand usage', () => {
    const usage = CursorParser.parseUsageSummary({
      billingCycleEnd: '2026-11-01T00:00:00.000Z',
      membershipType: 'pro',
      individualUsage: {
        plan: { enabled: true, used: 1500, limit: 2000 },
        onDemand: { enabled: true, used: 250, limit: 1000 },
      },
    })!;

    expect(usage.plan).toBe('pro');
    expect(usage.windows[0]).toMatchObject({
      label: 'Monthly',
      usedPercent: 75,
      spendUsd: 15,
      resetsAt: '2026-11-01T00:00:00.000Z',
    });
    expect(usage.windows[1]).toMatchObject({
      label: 'On-demand',
      usedPercent: 25,
      spendUsd: 2.5,
    });
  });

  it('prefers reported totalPercentUsed and maps live shape with apiPercentUsed', () => {
    const usage = CursorParser.parseUsageSummary({
      billingCycleEnd: '2026-11-07T14:20:43.000Z',
      membershipType: 'pro_plus',
      individualUsage: {
        plan: {
          enabled: true,
          used: 2190,
          limit: 7000,
          apiPercentUsed: 70.25,
          totalPercentUsed: 1.784,
        },
        onDemand: { enabled: true, used: 0, limit: 2500 },
      },
    })!;
    expect(usage.windows.map((w) => w.label)).toEqual(['Monthly', 'API models']);
    expect(usage.windows[0].usedPercent).toBeCloseTo(1.784, 3);
    expect(usage.windows[0].spendUsd).toBeCloseTo(21.9, 2);
    expect(usage.windows[1].usedPercent).toBeCloseTo(70.25, 2);
  });
});

describe('GoogleParser', () => {
  it('maps language-server quota summary with 5-hour before weekly', () => {
    const summary = {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            description: 'Models within this group: Gemini Flash, Gemini Pro',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.82, resetTime: '2026-10-30T22:08:26Z' },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.4, resetTime: '2026-10-24T03:08:26Z' },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            description: 'Claude Opus, GPT-OSS',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-10-30T22:08:26Z' },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-10-24T03:08:26Z' },
            ],
          },
        ],
      },
    };
    const windows = GoogleParser.parseQuotaSummary(summary)!;
    expect(windows.map((w) => w.label)).toEqual([
      'Gemini 5-hour',
      'Gemini weekly',
      'Claude/GPT 5-hour',
      'Claude/GPT weekly',
    ]);
    expect(windows[0].usedPercent).toBeCloseTo(60, 6);
    expect(windows[1].usedPercent).toBeCloseTo(18, 6);
    expect(windows[3].usedPercent).toBe(0);
  });

  it('reads agy usage --json CLI envelope and detects errors', () => {
    const cliJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.97, reset_time: '2026-12-28T20:14:50Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.92, reset_time: '2026-12-22T23:13:32Z' },
              ],
            },
          ],
        },
      },
    });
    expect(GoogleParser.tryReadCliFailure(cliJson)).toBeNull();
    const windows = GoogleParser.parseQuotaSummary(JSON.parse(cliJson))!;
    expect(windows.map((w) => w.label)).toEqual(['Gemini 5-hour', 'Gemini weekly']);
    expect(windows[0].usedPercent).toBeCloseTo(8, 6);
    expect(windows[1].usedPercent).toBeCloseTo(3, 6);

    const errJson = JSON.stringify({ status: 'ERROR', error: 'Please sign in first' });
    expect(GoogleParser.tryReadCliFailure(errJson)).toEqual({
      status: 'ERROR',
      detail: 'Please sign in first',
    });
  });

  it('parses user status email and AI plan name', () => {
    expect(
      GoogleParser.parseUserStatus(
        JSON.stringify({
          userStatus: {
            email: 'me@example.com',
            planStatus: { planInfo: { planName: 'Pro' } },
          },
        }),
      ),
    ).toEqual({ email: 'me@example.com', plan: 'AI Pro' });
  });
});
