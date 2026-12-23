'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { readFileSync } = require('node:fs');

const {
  verifyWebhookSignature,
  verifyWebhookPathSecret,
  extractPix,
  isValidEmail,
  buildExternalReference,
  parseExternalReference,
  refreshPendingCharge,
  reconcilePendingPixCharges,
  avisarFalhaVip,
  vipChargeId,
} = require('../mercadopago');
const { issuePortalSession, verifyPortalSession } = require('../portal-access');

test('aceita somente o segredo exato no caminho do webhook', () => {
  const secret = 'a'.repeat(64);
  assert.equal(verifyWebhookPathSecret(secret, secret), true);
  assert.equal(verifyWebhookPathSecret('b'.repeat(64), secret), false);
  assert.equal(verifyWebhookPathSecret('', secret), false);
});

test('valida assinatura oficial do webhook com comparação HMAC', () => {
  const secret = 'segredo-de-webhook-com-tamanho-suficiente';
  const dataId = 'ORD01ABCDEF';
  const requestId = 'request-123';
  const ts = '1781009491';
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
  const signature = crypto.createHmac('sha256', secret).update(manifest).digest('hex');

  assert.equal(verifyWebhookSignature({
    xSignature: `ts=${ts},v1=${signature}`,
    xRequestId: requestId,
    dataId,
    secret,
  }), true);
  assert.equal(verifyWebhookSignature({
    xSignature: `ts=${ts},v1=${'0'.repeat(64)}`,
    xRequestId: requestId,
    dataId,
    secret,
  }), false);
});

test('sessão do portal expira e não aceita adulteração', () => {
  const secret = 'abcdef0123456789abcdef0123456789';
  const token = issuePortalSession(42, secret, 1000);
  assert.deepEqual(verifyPortalSession(token, secret, 2000), {
    clienteId: '42',
    exp: 1801000,
  });
  assert.equal(verifyPortalSession(`${token}x`, secret, 2000), null);
  assert.equal(verifyPortalSession(token, secret, 1801001), null);
});

test('extrai somente os dados públicos necessários do Pix', () => {
  assert.deepEqual(extractPix({
    id: 'ORD123',
    status: 'action_required',
    transactions: { payments: [{ payment_method: {
      qr_code: '000201',
      qr_code_base64: 'base64',
      ticket_url: 'https://mercadopago.example/pix',
    } }] },
  }), {
    providerOrderId: 'ORD123',
    providerStatus: 'action_required',
    qrCode: '000201',
    qrCodeBase64: 'base64',
    ticketUrl: 'https://mercadopago.example/pix',
  });
});

test('valida e-mail do pagador', () => {
  assert.equal(isValidEmail('cliente@example.com'), true);
  assert.equal(isValidEmail('invalido'), false);
});

test('gera external_reference somente com caracteres aceitos pelo Mercado Pago', () => {
  const reference = buildExternalReference('123_travessia', 2);
  assert.equal(reference, 'kidex_pix_123_travessia_2');
  assert.match(reference, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(parseExternalReference(reference), {
    chargeId: '123_travessia',
    attempt: 2,
  });
});

test('continua reconhecendo external_reference do formato anterior', () => {
  assert.deepEqual(parseExternalReference('kidex_pix|123_comissao|4'), {
    chargeId: '123_comissao',
    attempt: 4,
  });
  assert.equal(parseExternalReference('referencia-invalida'), null);
});

test('gera uma cobrança VIP determinística por cliente e competência', () => {
  assert.equal(vipChargeId('cliente/38', '2026-10'), 'vip_cliente_38_2026-10');
  assert.equal(vipChargeId('cliente/38', '2026-11'), 'vip_cliente_38_2026-11');
});

test('avisa só o operador na primeira falha VIP, sem convite e sem repetir', async () => {
  const charge = { cliente_nome: 'Teste', vip_reinclusao_status: 'pendente' };
  const ref = { update: async campos => Object.assign(charge, campos) };
  const msgs = [];
  const enviar = async (...args) => msgs.push(args);
  await avisarFalhaVip(ref, charge, '5511999992222', enviar);
  await avisarFalhaVip(ref, { ...charge }, '5511999992222', enviar);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0][0], process.env.OPERATOR_PHONE || '5511995715042');
  assert.equal(msgs[0][2], true);
  assert.match(msgs[0][1], /Pagamento VIP confirmado.*Teste.*5511999992222/);
  assert.doesNotMatch(msgs[0][1], /https?:|chat\.whatsapp/i);
});

test('reinclusão VIP espera cinco minutos sem atrasar outros Pix', async () => {
  const chamadas = [];
  const loadPending = async () => [
    { provider_order_id: 'vip', vip_reinclusao_status: 'pendente',
      vip_reinclusao_proxima_em: { seconds: 300 } },
    { provider_order_id: 'pix' },
  ];
  for (const now of [60000, 299999, 300000]) {
    await reconcilePendingPixCharges({ now, loadPending, processOrder: async id => chamadas.push(id) });
  }
  assert.deepEqual(chamadas, ['pix', 'pix', 'vip', 'pix']);
});

test('pagamento VIP já confirmado continua tentando a reinclusão pendente', () => {
  const source = readFileSync(require.resolve('../mercadopago'), 'utf8');
  const blocoVip = source.indexOf("if (charge.tipo === 'mensalidade_vip')");
  const retornoDuplicado = source.indexOf("if (charge.status === 'pago') return", blocoVip);
  assert.ok(blocoVip >= 0 && retornoDuplicado > blocoVip, 'mensalidade VIP deve ser tratada antes do retorno duplicado');
  assert.match(source, /vip_reinclusao_status: 'pendente'/);
  assert.match(source, /where\('vip_reinclusao_status', '==', 'pendente'\)/);
});

test('consulta diretamente a order quando a cobrança ainda está pendente', async () => {
  const refreshed = { data: () => ({ status: 'pago' }) };
  const consulted = [];
  const snap = {
    data: () => ({ status: 'pendente', provider_order_id: 'ORD123' }),
    ref: { get: async () => refreshed },
  };

  const result = await refreshPendingCharge(snap, {
    processOrder: async (orderId) => { consulted.push(orderId); },
  });

  assert.deepEqual(consulted, ['ORD123']);
  assert.equal(result, refreshed);
});

test('não consulta novamente uma cobrança já confirmada', async () => {
  let consulted = false;
  const snap = { data: () => ({ status: 'pago', provider_order_id: 'ORD123' }) };

  const result = await refreshPendingCharge(snap, {
    processOrder: async () => { consulted = true; },
  });

  assert.equal(consulted, false);
  assert.equal(result, snap);
});

test('reconcilia cobranças pendentes ativas mesmo sem o portal aberto', async () => {
  const consulted = [];
  const result = await reconcilePendingPixCharges({
    now: 1000,
    loadPending: async () => [
      { status: 'pendente', provider_order_id: 'ORD_ATIVA', expira_em: { toMillis: () => 2000 } },
      { status: 'pendente', provider_order_id: 'ORD_EXPIRADA', expira_em: { toMillis: () => 900 } },
      { status: 'pendente', expira_em: { toMillis: () => 2000 } },
    ],
    processOrder: async (orderId) => {
      consulted.push(orderId);
      return { paid: true };
    },
  });

  assert.deepEqual(consulted, ['ORD_ATIVA']);
  assert.deepEqual(result, { checked: 1, paid: 1 });
});
