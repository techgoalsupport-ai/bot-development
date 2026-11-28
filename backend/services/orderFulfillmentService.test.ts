import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../config/configManager.ts';
import type { CommandsConfig } from '../types/bot.types.ts';
import { runWithTenant } from '../database/tenantContext.ts';
import { deleteTenantDb, initTenantDb } from '../database/tenantDbManager.ts';
import {
  recordTransaction,
  claimTransactionFulfillment,
  completeTransactionFulfillment,
  getTransactionByOrderId,
} from './transactionManager.ts';
import { formatXavieraCredentials } from './xavieraService.ts';
import {
  fulfillXavieraOrderForTransaction,
  buildPaymentSuccessDmMessage,
} from './orderFulfillmentService.ts';
import { resolvePlaceholders } from './placeholderHelper.ts';

function buildConfig(overrides: Partial<CommandsConfig> = {}): CommandsConfig {
  return {
    ...DEFAULT_CONFIG,
    xavieraApiKey: 'xvs_test_key',
    xavieraBaseUrl: 'https://xavierastore.com/api/v1',
    storeInfo: {
      storeName: 'Wanzt Digital',
      ownerName: 'Owner Test',
      ownerNumber: '628111111111',
      adminName: 'Admin CS',
      adminNumber: '628199999999',
    },
    ...overrides,
  };
}

test('formatXavieraCredentials formats pipe-separated fields, single-field links, lowercase https, and multi-item lines', () => {
  const pair = formatXavieraCredentials([
    { email: 'contohemail@gmail.com', password: 'Admin123' },
  ]);
  assert.equal(pair.credentialsText, 'contohemail@gmail.com | Admin123');

  const withExtra = formatXavieraCredentials([
    { email: 'buyer@example.com', password: 'rahasia123', pin: '4545' },
  ]);
  assert.equal(withExtra.credentialsText, 'buyer@example.com | rahasia123 | 4545');

  const singleFieldUrl = formatXavieraCredentials([
    { email: 'Https://www.canva.com/brand/join?token=AbC123', password: '' },
  ]);
  assert.equal(singleFieldUrl.credentialsText, 'https://www.canva.com/brand/join?token=AbC123');

  const linkWithNote = formatXavieraCredentials([
    {
      email: 'Https://www.canva.com/brand/join?token=EvwbRrqdCpWujkn39fzxyg&invitationDestinationType=group',
      password: 'lapor ke admin wa',
    },
  ]);
  assert.equal(
    linkWithNote.credentialsText,
    'https://www.canva.com/brand/join?token=EvwbRrqdCpWujkn39fzxyg&invitationDestinationType=group | lapor ke admin wa'
  );

  const plainString = formatXavieraCredentials('Http://example.com/claim/XYZ');
  assert.equal(plainString.credentialsText, 'http://example.com/claim/XYZ');

  const multi = formatXavieraCredentials([
    { email: 'a@test.com', password: 'p1' },
    { email: 'b@test.com', password: 'p2' },
  ]);
  assert.equal(multi.credentialsText, 'a@test.com | p1\nb@test.com | p2');
});

test('fulfillXavieraOrderForTransaction sends POST order and persists credentials and snk', async () => {
  const calls: Array<{ productId: string; variantId?: string; qty?: number }> = [];
  const completed: any[] = [];

  const outcome = await fulfillXavieraOrderForTransaction(
    {
      orderId: 'ORD-TEST-001',
      config: buildConfig(),
      productName: 'Viu',
      variantName: '1 Bulan',
      xavieraProductId: 'p_viu',
      xavieraVariantId: 'vr_viu1b',
    },
    {
      claim: () => ({ claimed: true }),
      complete: (orderId, result) => completed.push({ orderId, result }),
      createOrder: async (_cfg, params) => {
        calls.push(params);
        return {
          success: true,
          order: {
            id: 'o_9f8e7d6c',
            productName: 'Viu 1 Bulan',
            credentials: [{ email: 'viu@example.com', password: 'pass123' }],
            snk: 'Garansi full 30 hari, dilarang ganti password.',
            total: 1000,
          },
          saldo: 99000,
        };
      },
    }
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { productId: 'p_viu', variantId: 'vr_viu1b', qty: 1 });
  assert.equal(outcome.status, 'fulfilled');
  assert.equal(outcome.supplierOrderId, 'o_9f8e7d6c');
  assert.equal(outcome.credentialsText, 'viu@example.com | pass123');
  assert.equal(outcome.snk, 'Garansi full 30 hari, dilarang ganti password.');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].result.supplierStatus, 'fulfilled');
  assert.equal(completed[0].result.supplierOrderId, 'o_9f8e7d6c');
  assert.equal(completed[0].result.snk, 'Garansi full 30 hari, dilarang ganti password.');
});

test('fulfillXavieraOrderForTransaction is idempotent when already fulfilled', async () => {
  let orderCalled = false;
  const outcome = await fulfillXavieraOrderForTransaction(
    {
      orderId: 'ORD-TEST-002',
      config: buildConfig(),
      productName: 'Netflix',
      variantName: '1 Bulan',
    },
    {
      claim: () => ({
        claimed: false,
        reason: 'already_fulfilled',
        existing: {
          id: 'TRX-ORD-TEST-002',
          orderId: 'ORD-TEST-002',
          customerNumber: '628511111111',
          customerName: 'Buyer',
          productName: 'Netflix',
          variantName: '1 Bulan',
          category: 'Streaming',
          nominal: 25000,
          uniqueCode: 10,
          total: 25010,
          sellingPrice: 25000,
          costPrice: 20000,
          discountAmount: 0,
          profit: 5000,
          status: 'paid',
          supplierOrderId: 'o_cached_1',
          supplierStatus: 'fulfilled',
          credentialsJson: JSON.stringify([{ email: 'cached@test.com', password: 'secret' }]),
          snk: 'S&K tersimpan',
          createdAt: '',
          updatedAt: '',
        },
      }),
      createOrder: async () => {
        orderCalled = true;
        return { success: false, error: 'Should not be called' };
      },
    }
  );

  assert.equal(orderCalled, false);
  assert.equal(outcome.status, 'fulfilled');
  assert.equal(outcome.fromCache, true);
  assert.equal(outcome.supplierOrderId, 'o_cached_1');
  assert.equal(outcome.credentialsText, 'cached@test.com | secret');
  assert.equal(outcome.snk, 'S&K tersimpan');
});

test('fulfillXavieraOrderForTransaction records failure cleanly and builds fallback message', async () => {
  const completed: any[] = [];
  const outcome = await fulfillXavieraOrderForTransaction(
    {
      orderId: 'ORD-TEST-003',
      config: buildConfig(),
      productName: 'Netflix',
      variantName: '1 Bulan',
      xavieraProductId: 'p_netflix1',
    },
    {
      claim: () => ({ claimed: true }),
      complete: (orderId, result) => completed.push({ orderId, result }),
      createOrder: async () => ({
        success: false,
        status: 400,
        error: 'Saldo tidak cukup. Butuh Rp 25.000.',
      }),
    }
  );

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error, 'Saldo tidak cukup. Butuh Rp 25.000.');
  assert.equal(outcome.snk, '');
  assert.match(outcome.credentialsText, /ORD-TEST-003/);
  assert.equal(completed[0].result.supplierStatus, 'failed');
  assert.equal(completed[0].result.deliveryError, 'Saldo tidak cukup. Butuh Rp 25.000.');
});

test('resolvePlaceholders and buildPaymentSuccessDmMessage handle credentials, empty/non-empty snk, and legacy fallback', () => {
  const cfg = buildConfig();
  const ctx = {
    name: 'Netflix',
    variant: '1 Bulan',
    orderId: 'ORD-100',
    total: 25100,
    customerName: 'Budi',
    credentials: 'budi@netflix.test | pass123',
    snk: 'Jangan ubah email atau password',
    supplierOrderId: 'o_abc123',
    supplierStatus: 'fulfilled',
  };

  const withTokens = resolvePlaceholders(
    'Halo {customerName}, bayar Rp {totalPrice}. ID: {supplierOrderId}\n{credentials}\nS&K: {snk}',
    cfg,
    ctx
  );
  assert.equal(
    withTokens,
    'Halo Budi, bayar Rp 25.100. ID: o_abc123\nbudi@netflix.test | pass123\nS&K: Jangan ubah email atau password'
  );

  // Empty snk renders as empty string ""
  const withEmptySnk = resolvePlaceholders('{credentials}\n{snk}', cfg, { ...ctx, snk: '' });
  assert.equal(withEmptySnk, 'budi@netflix.test | pass123\n');

  const fulfillment = {
    status: 'fulfilled' as const,
    supplierOrderId: 'o_abc123',
    credentialsText: ctx.credentials,
    snk: ctx.snk,
    credentials: [{ email: 'budi@netflix.test', password: 'pass123' }],
  };

  // Template with {credentials} should NOT duplicate block and should NOT auto-append snk if {snk} omitted
  const explicitMsg = buildPaymentSuccessDmMessage('Akun:\n{credentials}', cfg, ctx, fulfillment);
  assert.equal(explicitMsg, 'Akun:\nbudi@netflix.test | pass123');

  // Legacy template without {credentials} MUST auto-append credential block, without auto-appending snk
  const legacyMsg = buildPaymentSuccessDmMessage(
    'Pembayaran order #{orderId} lunas!',
    cfg,
    ctx,
    fulfillment
  );
  assert.match(legacyMsg, /^Pembayaran order #ORD-100 lunas!/);
  assert.match(legacyMsg, /Detail Akun \/ Kredensial Anda/);
  assert.match(legacyMsg, /budi@netflix\.test \| pass123/);
  assert.doesNotMatch(legacyMsg, /Jangan ubah email/);
});

test('SQLite atomic claimTransactionFulfillment prevents concurrent double-claim and stores snk', async (t) => {
  const tempTenant = `t_test_fulfill_${Date.now()}`;
  t.after(() => {
    try {
      deleteTenantDb(tempTenant);
    } catch {}
    const dbDir = path.resolve(process.cwd(), 'database', 'tenants');
    for (const ext of ['', '-wal', '-shm']) {
      const f = path.join(dbDir, `${tempTenant}.db${ext}`);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  });

  await runWithTenant(tempTenant, () => {
    initTenantDb(tempTenant);
    recordTransaction({
      orderId: 'ORD-SQL-1',
      customerNumber: '628522222222',
      customerName: 'Siti',
      productName: 'Viu',
      variantName: '1 Bulan',
      nominal: 5000,
      uniqueCode: 11,
      total: 5011,
      xavieraProductId: 'p_viu',
      xavieraVariantId: 'vr_viu1b',
      status: 'paid',
    });

    const first = claimTransactionFulfillment('ORD-SQL-1');
    assert.equal(first.claimed, true);
    assert.equal(first.existing?.xavieraProductId, 'p_viu');
    assert.equal(first.existing?.xavieraVariantId, 'vr_viu1b');

    const second = claimTransactionFulfillment('ORD-SQL-1');
    assert.equal(second.claimed, false);
    assert.equal(second.reason, 'in_progress');

    completeTransactionFulfillment('ORD-SQL-1', {
      supplierOrderId: 'o_xav_77',
      supplierStatus: 'fulfilled',
      credentials: [{ email: 'siti@viu.test', password: 'abc' }],
      snk: 'Wajib login di 1 device',
    });

    const third = claimTransactionFulfillment('ORD-SQL-1');
    assert.equal(third.claimed, false);
    assert.equal(third.reason, 'already_fulfilled');
    const saved = getTransactionByOrderId('ORD-SQL-1');
    assert.equal(saved?.supplierOrderId, 'o_xav_77');
    assert.equal(saved?.supplierStatus, 'fulfilled');
    assert.equal(saved?.snk, 'Wajib login di 1 device');
  });
});
