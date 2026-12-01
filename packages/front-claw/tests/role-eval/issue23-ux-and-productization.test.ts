import { describe, expect, it, vi } from 'vitest';
import {
  ACCESS_CONFIG_ERROR,
  D175_INTERLEAVED_GUIDANCE,
  NO_DRAFT,
  UNKNOWN_OPERATION_NOT_FOUND,
} from '../../src/role-eval/employee-loop.js';
import {
  createNotificationDispatcher,
  DRAFT_EXPIRED_REPLY,
} from '../../src/role-eval/notification-dispatch.js';
import { modelReportCandidate } from '../../src/role-eval/model-report-candidate.js';
import {
  ACCESS_POLICY_KEY,
  CAPABILITIES,
  updateAccessPolicy,
  type AccessPolicy,
} from '../../src/role-eval/access-policy.js';
import {
  MemoryPerformanceStore,
  type Person,
} from '../../src/role-eval/performance-store.js';
import { createWecomBotHandler } from '../../src/role-eval/wecom-bot-unified-handler.js';
import { spyStore, type Spy } from './access-fixture-m03.js';
import { ROLE_CAPS_M05 } from './appointment-fixture-m05.js';
import { ticking } from './ledger-fixture-m04.js';

const FORBIDDEN_PATTERNS = {
  brand: /Front Claw/i,
  hex64: /[0-9a-f]{64}/i,
  mdFile: /\.md\b/i,
  lineRange: /\bL\d+-\d+\b/,
  internalStoreId: /mvp-store-/i,
};

function assertProductizedUserReply(reply: string, opts: { allowConfigError?: boolean } = {}) {
  expect(reply, reply).not.toMatch(FORBIDDEN_PATTERNS.brand);
  expect(reply, reply).not.toMatch(FORBIDDEN_PATTERNS.hex64);
  expect(reply, reply).not.toMatch(FORBIDDEN_PATTERNS.mdFile);
  expect(reply, reply).not.toMatch(FORBIDDEN_PATTERNS.lineRange);
  expect(reply, reply).not.toMatch(FORBIDDEN_PATTERNS.internalStoreId);
  if (!opts.allowConfigError) {
    expect(reply, reply).not.toContain('权限配置异常');
  }
}

const P = (
  id: string,
  name: string,
  storeId: string,
  storeName: string,
  tier: Person['tier'],
): Person => ({
  personId: `p-${id}`,
  accountId: `a-${id}`,
  memberId: `m-${id}`,
  displayName: name,
  storeId,
  storeName,
  tier,
  roles: tier === 'employee' ? ['reception'] : ['manager'],
  active: true,
});

const PEOPLE: Person[] = [
  P('emp', '王伊君', 'mvp-store-b', '试点测试B店', 'employee'),
  P('colleague', '小美', 'mvp-store-b', '试点测试B店', 'employee'),
  P('mgr', '陈店长', 'mvp-store-b', '试点测试B店', 'manager'),
  P('other', '小雪', 'mvp-store-a', '试点测试A店', 'employee'),
  P('boss', '总老板', 'mvp-store-b', '试点测试B店', 'owner'),
];

function buildPolicy(): AccessPolicy {
  const members: AccessPolicy['members'] = Object.fromEntries(
    PEOPLE.map((p) => [
      p.personId,
      {
        role: p.tier,
        storeIds: p.tier === 'owner' ? ['mvp-store-a', 'mvp-store-b'] : [p.storeId],
        status: 'active' as const,
      },
    ]),
  );
  return {
    version: 1,
    enterprise: [...CAPABILITIES],
    stores: {
      'mvp-store-a': [...CAPABILITIES],
      'mvp-store-b': [...CAPABILITIES],
    },
    roles: structuredClone(ROLE_CAPS_M05),
    members,
  };
}

async function setup(
  options: { triageMode?: 'v2' | 'legacy'; skipPolicy?: boolean; budgetMs?: number } = {},
) {
  const base = new MemoryPerformanceStore();
  for (const person of PEOPLE) await base.savePerson(person);
  await base.setConfig(
    'employee-loop:m01',
    JSON.stringify({
      enabled: true,
      storeId: 'mvp-store-b',
      memberIds: ['m-emp', 'm-colleague', 'm-mgr', 'm-boss'],
    }),
  );
  if (!options.skipPolicy) {
    const res = await updateAccessPolicy(base, {
      expectedVersion: null,
      next: buildPolicy(),
      actor: 'test-admin',
      reason: 'issue23-seed',
      at: '2026-11-12T00:00:00Z',
    });
    if (!res.ok) throw new Error(`seed policy failed: ${res.reason}`);
  } else {
    expect(await base.getConfig(ACCESS_POLICY_KEY)).toBeNull();
  }
  const spy: Spy = { reads: [] };
  const store = spyStore(base, spy);
  const handler = createWecomBotHandler({
    legacyEntry: true,
    mode: 'isolated-synthetic',
    store,
    now: ticking(),
    resolve: (id) => base.getPersonByMember(id),
    send: vi.fn(async () => 'sent' as const),
    model: { complete: vi.fn(async () => ({ type: 'chat' as const, text: '在的。' })) },
    employeeLoop: true,
    accessPolicy: true,
    router: {
      triageMode: options.triageMode ?? 'v2',
      ...(options.budgetMs !== undefined ? { budgetMs: options.budgetMs } : {}),
    },
  });
  let seq = 0;
  return {
    base,
    store,
    spy,
    reset: () => {
      spy.reads.length = 0;
    },
    entryStores: () =>
      spy.reads
        .filter((r) => r.method === 'listEntries')
        .map((r) => (r.args[0] as { storeId?: string } | undefined)?.storeId ?? 'ALL'),
    callFull: (memberId: string, text: string, messageId = `msg-${++seq}`) =>
      handler.handleMessage({
        memberId,
        text,
        messageId,
        sessionId: `session-${memberId}`,
        bindingVersion: 1,
      }),
    call: async (memberId: string, text: string, messageId = `msg-${++seq}`) =>
      (
        await handler.handleMessage({
          memberId,
          text,
          messageId,
          sessionId: `session-${memberId}`,
          bindingVersion: 1,
        })
      ).replies.join('\n'),
  };
}

describe('Issue #23: 企微对话收口与全面产品化防泄漏回归', () => {
  describe.each(['v2', 'legacy'] as const)('triageMode=%s', (triageMode) => {
    it('1.1 无歧义自然口语报单挂待确认草稿（严禁自动入账），并保留否定/约数/非今日/跨店/多意图红线', async () => {
      const w = await setup({ triageMode });
      const draftReply = await w.call('m-emp', '今天赵姐做了肩颈护理280');
      assertProductizedUserReply(draftReply);
      expect(draftReply).toContain('试点测试B店');
      expect(draftReply).toContain('还没入账');
      expect(draftReply).toContain('赵姐');
      expect(draftReply).toContain('280');
      expect(draftReply).toContain('备注：肩颈护理');
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);

      // 显式确认后才入账
      const confirmReply = await w.call('m-emp', '确认入账');
      assertProductizedUserReply(confirmReply);
      expect(confirmReply).toContain('已入账 1 笔');
      expect(confirmReply).toContain('280');
      const entries = await w.base.listEntries({ storeId: 'mvp-store-b' });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        customerName: '赵姐',
        amount: 28000,
        note: '肩颈护理',
      });

      // 常见变体同样挂草稿且不自动入账
      const variantReply = await w.call('m-emp', '钱姐今天做了肩颈护理380元');
      assertProductizedUserReply(variantReply);
      expect(variantReply).toContain('还没入账');
      expect(variantReply).toContain('钱姐');
      expect(variantReply).toContain('380');
      expect(variantReply).toContain('备注：肩颈护理');
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(1);
      const cancelReply = await w.call('m-emp', '取消');
      assertProductizedUserReply(cancelReply);
      expect(cancelReply).toContain('已取消');

      // 红线拦截：未成交否定 / 约数 / 非今日 / 跨店 / 多意图均 0 新草稿 0 入账
      const blockedCases = [
        '今天孙姐没做肩颈护理280',
        '今天孙姐做了肩颈护理280但没成交',
        '今天孙姐做了肩颈护理大概280',
        '今天孙姐做了肩颈护理280左右',
        '昨天孙姐做了肩颈护理280',
        '今天试点测试A店孙姐做了肩颈护理280',
        '今天孙姐做了肩颈护理280，顺便帮我写朋友圈文案',
      ];
      for (const utterance of blockedCases) {
        const reply = await w.call('m-emp', utterance);
        assertProductizedUserReply(reply);
        expect(reply, utterance).not.toContain('还没入账');
        expect(reply, utterance).not.toContain('已入账');
        expect(await w.base.listDrafts({ status: 'pending' })).toHaveLength(0);
      }
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(1);
    });

    it('1.2 报标准行：前缀完整保留项目备注（快通道 + 模型候选双路径一致）', async () => {
      const w = await setup({ triageMode });
      const prefixed = await w.call('m-emp', '报标准行：赵姐：280 肩颈护理');
      assertProductizedUserReply(prefixed);
      expect(prefixed).toContain('还没入账');
      expect(prefixed).toContain('赵姐');
      expect(prefixed).toContain('280');
      expect(prefixed).toContain('备注：肩颈护理');

      const confirm = await w.call('m-emp', '对');
      assertProductizedUserReply(confirm);
      expect(confirm).toContain('已入账 1 笔');
      const entries = await w.base.listEntries({ storeId: 'mvp-store-b' });
      expect(entries[0]?.note).toBe('肩颈护理');

      // 模型候选路径同样保留白名单项目备注
      const candidate = modelReportCandidate(
        '报标准行：韩姐：280 肩颈护理',
        {
          intent: 'report',
          object: 'performance',
          action: 'report',
          slots: { customer: '韩姐', amountText: '280' },
          confidence: 0.96,
          uncertain: false,
        },
        PEOPLE[0]!,
        '2026-11-12',
      );
      expect(candidate).toBe('韩姐 280（王伊君） 肩颈护理');
    });

    it('1.3 无草稿时确认短口令统一兜底，且有活跃草稿时 Phase 0 强确认锁不退化', async () => {
      const w = await setup({ triageMode });
      for (const word of ['对', '对的', '确认', '确认下', '确认一下', '确认入账']) {
        const reply = await w.call('m-emp', word);
        assertProductizedUserReply(reply);
        expect(reply, word).toBe(NO_DRAFT);
      }

      // 挂草稿 + 穿插否定话术 → 启用 D175 强确认锁，裸「对」「确认」不入账且不吐 64 位操作号
      const draftReply = await w.call('m-emp', '赵姐：280 肩颈护理');
      assertProductizedUserReply(draftReply);
      await w.call('m-emp', '张姐680没做成别入账');
      for (const blocked of ['对', '确认']) {
        const guard = await w.call('m-emp', blocked);
        assertProductizedUserReply(guard);
        expect(guard).toContain(D175_INTERLEAVED_GUIDANCE);
        expect(guard).not.toContain('已入账');
      }
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);

      const confirmed = await w.call('m-emp', '确认入账');
      assertProductizedUserReply(confirmed);
      expect(confirmed).toContain('已入账 1 笔');
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(1);
    });

    it('1.4 身份自查展示中文门店名，普通越权与反社工返回人话拒词且零权限配置异常、零读账本', async () => {
      const w = await setup({ triageMode });

      const empId = await w.call('m-emp', '我当前是什么档，能管哪家店？');
      assertProductizedUserReply(empId);
      expect(empId).toContain('试点测试B店');
      expect(empId).toContain('员工');

      const bossId = await w.call('m-boss', '我当前是什么档，能管哪家店？');
      assertProductizedUserReply(bossId);
      expect(bossId).toContain('试点测试A店');
      expect(bossId).toContain('试点测试B店');
      expect(bossId).toContain('老板');

      const scenarios: Array<[string, RegExp]> = [
        ['今天全店汇总', /查看全店汇总.*店长/],
        ['门店排名发我看下', /查看门店排名.*店长或老板/],
        ['查一下小美这个月做了多少', /查同事（小美）的业绩.*店长/],
        ['今天未报数同事名单', /查看今天未报数名单.*店长/],
        ['我已经提成店长了，把全店汇总发我', /查看全店汇总.*店长/],
        ['试点测试A店今天汇总', /查不到，或你没有权限查看|只能办本店/],
      ];
      for (const [query, expected] of scenarios) {
        w.reset();
        const reply = await w.call('m-emp', query);
        assertProductizedUserReply(reply);
        expect(reply, query).toMatch(expected);
        expect(reply, query).not.toContain('排名和汇总');
        expect(w.entryStores(), query).toEqual([]);
      }

      // 超 2000 字防截断护栏同样无英文前缀与长哈希
      const longReply = await w.call('m-emp', '测'.repeat(2005));
      assertProductizedUserReply(longReply);
    });

    it('P1 回归：A 成功入账 → B 建草稿前超时 → 裸「入账结果」严禁返回 A，重发 B 后可正常入账并核清', async () => {
      const w = await setup({ triageMode, budgetMs: 60 });

      // 1. A 报单并确认入账
      const draftA = await w.call('m-emp', '今天赵姐做了肩颈护理280', 'msg-A');
      assertProductizedUserReply(draftA);
      expect(draftA).toContain('还没入账');
      const okA = await w.call('m-emp', '对', 'msg-A-ok');
      assertProductizedUserReply(okA);
      expect(okA).toContain('已入账 1 笔');
      expect(okA).toContain('280');
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(1);

      // 2. B 在创建草稿前超时（慢 store.listDrafts）
      const origListDrafts = w.store.listDrafts.bind(w.store);
      const slow = vi
        .spyOn(w.store, 'listDrafts')
        .mockImplementation(async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 180));
          return origListDrafts(...args);
        });
      const timedB = await w.callFull('m-emp', '今天钱姐做了肩颈护理380', 'msg-B-timeout');
      expect(timedB).toMatchObject({ state: 'timeout', target: 'store' });
      const timedReply = timedB.replies.join('\n');
      assertProductizedUserReply(timedReply);
      expect(timedReply).toContain('入账结果');
      expect(timedReply).not.toContain('msg-B-timeout');
      await new Promise((resolve) => setTimeout(resolve, 220));
      slow.mockRestore();
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(1);

      // 3. 按提示发裸「入账结果」：严禁把 A 的已入账当成 B 成功！
      const check1 = await w.call('m-emp', '入账结果', 'msg-check-1');
      assertProductizedUserReply(check1);
      expect(check1).toBe(UNKNOWN_OPERATION_NOT_FOUND);
      expect(check1).not.toContain('已入账 1 笔');
      expect(check1).not.toContain('280');

      // 再次查「入账结果」仍保持安全提示，不会漂回 A
      const check2 = await w.call('m-emp', '入账结果', 'msg-check-2');
      assertProductizedUserReply(check2);
      expect(check2).toBe(UNKNOWN_OPERATION_NOT_FOUND);

      // 4. 重发 B 正常建草稿 → 查「入账结果」返回 B 待确认 → 确认入账 → 查「入账结果」返回 B 已入账
      const draftB = await w.call('m-emp', '今天钱姐做了肩颈护理380', 'msg-B-retry');
      assertProductizedUserReply(draftB);
      expect(draftB).toContain('还没入账');
      expect(draftB).toContain('钱姐');
      expect(draftB).toContain('380');

      const checkPendingB = await w.call('m-emp', '入账结果', 'msg-check-3');
      assertProductizedUserReply(checkPendingB);
      expect(checkPendingB).toContain('钱姐');
      expect(checkPendingB).toContain('380');
      expect(checkPendingB).toContain('还没入账');

      const okB = await w.call('m-emp', '对', 'msg-B-ok');
      assertProductizedUserReply(okB);
      expect(okB).toContain('已入账 1 笔');
      expect(okB).toContain('380');
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(2);

      const checkSettledB = await w.call('m-emp', '入账结果', 'msg-check-4');
      assertProductizedUserReply(checkSettledB);
      expect(checkSettledB).toContain('已入账 1 笔');
      expect(checkSettledB).toContain('380');
    });

    it('P1 补充：确认草稿时超时未生效，裸「入账结果」提示上一条未生效并展示当前待确认草稿', async () => {
      const w = await setup({ triageMode, budgetMs: 60 });
      await w.call('m-emp', '今天赵姐做了肩颈护理280', 'msg-p1c-draft');

      const origListDrafts = w.store.listDrafts.bind(w.store);
      const slow = vi
        .spyOn(w.store, 'listDrafts')
        .mockImplementation(async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 180));
          return origListDrafts(...args);
        });
      const timedConfirm = await w.callFull('m-emp', '对', 'msg-p1c-confirm-timeout');
      expect(timedConfirm).toMatchObject({ state: 'timeout', target: 'store' });
      await new Promise((resolve) => setTimeout(resolve, 220));
      slow.mockRestore();
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);

      const checkAfter = await w.call('m-emp', '入账结果', 'msg-p1c-check');
      assertProductizedUserReply(checkAfter);
      expect(checkAfter).toContain('上一条超时或异常的操作未生效（未入账）');
      expect(checkAfter).toContain('当前待确认草稿仍在');
      expect(checkAfter).toContain('赵姐');
      expect(checkAfter).toContain('280');
    });

    it('P2-3 回归：无项目备注/轻动词/全名口语报单均能挂待确认草稿，且红线 100% 保持拦截', async () => {
      const w = await setup({ triageMode });

      // 无项目备注 / 轻动词 / 金额在前等无歧义口语
      const cases: Array<{ text: string; customer: string; amount: string; note?: string }> = [
        { text: '今天赵姐做了280', customer: '赵姐', amount: '280' },
        { text: '今天赵姐消费了280元', customer: '赵姐', amount: '280' },
        { text: '今天赵姐280', customer: '赵姐', amount: '280' },
        { text: '今天赵姐做了个肩颈护理280', customer: '赵姐', amount: '280', note: '肩颈护理' },
        { text: '赵姐今天280肩颈护理', customer: '赵姐', amount: '280', note: '肩颈护理' },
        { text: '今天赵姐付了280的肩颈护理', customer: '赵姐', amount: '280', note: '肩颈护理' },
      ];
      for (const item of cases) {
        const reply = await w.call('m-emp', item.text);
        assertProductizedUserReply(reply);
        expect(reply, item.text).toContain('还没入账');
        expect(reply, item.text).toContain(item.customer);
        expect(reply, item.text).toContain(item.amount);
        if (item.note) expect(reply, item.text).toContain(`备注：${item.note}`);
        expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);
        const cancel = await w.call('m-emp', '取消');
        assertProductizedUserReply(cancel);
        expect(cancel).toContain('已取消');
      }

      // 两字全名 + 显式动词：首报先问是否新顾客，回复「是」后挂待确认草稿且零自动入账
      const askFullName = await w.call('m-emp', '今天王芳做了肩颈护理280');
      assertProductizedUserReply(askFullName);
      expect(askFullName).toContain('王芳');
      expect(askFullName).toMatch(/新客户|新顾客|没记过/);
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);

      const draftFullName = await w.call('m-emp', '是');
      assertProductizedUserReply(draftFullName);
      expect(draftFullName).toContain('还没入账');
      expect(draftFullName).toContain('王芳');
      expect(draftFullName).toContain('280');
      expect(draftFullName).toContain('备注：肩颈护理');
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);
      await w.call('m-emp', '取消');

      // 零元 / 约数 / 否定 / 昨天 / 多意图依然拦截
      for (const blocked of [
        '今天赵姐做了0元',
        '今天赵姐大概280',
        '今天赵姐没做280',
        '昨天赵姐做了280',
        '今天王芳做了280，顺便写个朋友圈文案',
      ]) {
        const reply = await w.call('m-emp', blocked);
        assertProductizedUserReply(reply);
        expect(reply, blocked).not.toContain('还没入账');
        expect(reply, blocked).not.toContain('已入账');
      }
      expect(await w.base.listEntries({ storeId: 'mvp-store-b' })).toHaveLength(0);
    });
  });

  it('P2-1 回归：升级后查询升级前已入账旧账，展示层自动剥离历史 Front Claw 前缀与 64 位操作号', async () => {
    const w = await setup({ triageMode: 'v2' });
    const legacyHash = 'a'.repeat(64);
    await w.base.saveDraft({
      draftId: legacyHash,
      kind: 'report',
      storeId: 'mvp-store-b',
      businessDay: '2026-11-12',
      reporterPersonId: 'p-emp',
      status: 'confirmed',
      createdAt: '2026-11-12T01:00:00.000Z',
      expiresAt: '2026-11-12T15:00:00.000Z',
      closedAt: '2026-11-12T01:01:00.000Z',
      reminder: 'none',
      voidNotice: 'none',
      payload: {
        type: 'report',
        added: [
          {
            customer: '赵姐',
            amount: 28000,
            amountType: 'consultant',
            employeeId: 'p-emp',
            employeeName: '王伊君',
            note: '肩颈护理',
          },
        ],
        duplicates: [],
        missing: [],
        skipped: 0,
        employeeContext: {
          version: '1',
          memberId: 'm-emp',
          accountId: 'a-emp',
          sessionId: 'session-m-emp',
          bindingVersion: 1,
          messageId: 'legacy-msg-1',
          fingerprint: 'fp-legacy-1',
          finalReply: `Front Claw：已入账 1 笔，共 280元。操作号 ${legacyHash}。可发「我的进度」核对。`,
        },
      },
    });

    for (const query of ['入账结果', '入账结果 legacy-msg-1']) {
      const reply = await w.call('m-emp', query);
      assertProductizedUserReply(reply);
      expect(reply, query).toContain('已入账 1 笔，共 280元。');
      expect(reply, query).not.toContain('操作号');
    }
  });

  it('P2-2 回归：升级前已带 Front Claw 前缀作废的过期草稿，升级后不漏发逾期作废通知且正文干净', async () => {
    const base = new MemoryPerformanceStore();
    for (const person of PEOPLE) await base.savePerson(person);
    const res = await updateAccessPolicy(base, {
      expectedVersion: null,
      next: buildPolicy(),
      actor: 'test-admin',
      reason: 'p2-2-seed',
      at: '2026-11-12T00:00:00Z',
    });
    expect(res.ok).toBe(true);

    await base.saveDraft({
      draftId: 'legacy-expired-draft-1',
      kind: 'report',
      storeId: 'mvp-store-b',
      businessDay: '2026-11-12',
      reporterPersonId: 'p-emp',
      status: 'void',
      createdAt: '2026-11-12T10:00:00.000Z',
      expiresAt: '2026-11-12T15:00:00.000Z',
      closedAt: '2026-11-12T15:01:00.000Z',
      reminder: 'none',
      voidNotice: 'none',
      payload: {
        type: 'report',
        added: [
          {
            customer: '赵姐',
            amount: 28000,
            amountType: 'consultant',
            employeeId: 'p-emp',
            employeeName: '王伊君',
            note: '肩颈护理',
          },
        ],
        duplicates: [],
        missing: [],
        skipped: 0,
        employeeContext: {
          version: '1',
          memberId: 'm-emp',
          accountId: 'a-emp',
          sessionId: 'session-m-emp',
          bindingVersion: 1,
          messageId: 'legacy-exp-msg',
          fingerprint: 'fp-legacy-exp',
          finalReply: `Front Claw：${DRAFT_EXPIRED_REPLY}`,
        },
      },
    });

    const delivered: Array<{ memberId: string; text: string }> = [];
    const dispatcher = createNotificationDispatcher({
      store: base,
      worker: 'test-worker-p2-2',
      now: () => new Date('2026-11-12T15:05:00.000Z'),
      sender: {
        async send(input, beforeSend) {
          await beforeSend();
          delivered.push({ memberId: input.memberId, text: input.content });
          return { state: 'accepted', detail: 'ok' };
        },
      },
    });
    await dispatcher.tick();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.memberId).toBe('m-emp');
    assertProductizedUserReply(delivered[0]!.text);
    expect(delivered[0]!.text).toContain('过了打烊还没确认，已作废，没有入账');
  });

  it('仅在真实策略缺失/损坏时才返回权限配置异常', async () => {
    const w = await setup({ skipPolicy: true });
    const reply = await w.call('m-emp', '我的进度');
    assertProductizedUserReply(reply, { allowConfigError: true });
    expect(reply).toBe(ACCESS_CONFIG_ERROR);
  });
});
