'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { competenciaAnterior, cadastrosPrincipais } = require('../ciclo-vip');
const banco = registros => ({ collection: col => ({ doc: id => ({
  get: async () => ({ data: () => registros[col + '/' + id] }),
}) }) });
const cliente = { data_vencimento_mensalidade: 29, mensalidade_competencia_paga: '2026-10' };

test('retoma o aviso de novembro sem cobrar quem já pagou', async () => {
  const db = banco({ 'ciclos_mensalidade_vip/50_2026-11': { status: 'cobrando', avisos_enviados: 1 } });
  const consultar = c => competenciaAnterior(db, '50', c, '2026-12-22');
  assert.equal(await consultar(cliente), '2026-11');
  assert.equal(await consultar({ ...cliente, mensalidade_competencia_paga: '2026-11' }), null);
  assert.equal(await consultar({ ...cliente, historico_pagamentos_mensalidade: [{ data: '2026-11-30' }] }), null);
  assert.equal(await consultar({ ...cliente, data_entrada_grupo: '2026-12-01' }), null);
});

test('vencimento no último dia abre o ciclo em janeiro apenas com aviso confirmado', async () => {
  const c = { data_vencimento_mensalidade: 31 };
  const db = banco({ 'avisos_mensalidade_vip/1_2026-12-31': { status: 'enviado', tipo: 'preventivo' } });
  assert.equal(await competenciaAnterior(db, '1', c, '2027-01-01'), '2026-12');
  assert.equal(await competenciaAnterior(banco({}), '1', c, '2027-01-01'), null);
});

test('mesmo CPF e telefone prioriza cadastro com pagamento, preservando homônimos', () => {
  const doc = (id, data, cpf = '00000000000') => ({ id, data: () => ({
    cpf, telefone: '(11) 99999-0000', data_pagamento_mensalidade: data,
  }) });
  const docs = [doc(60, null), doc(5, '2026-11-30'), doc(70, null, '11111111111')];
  assert.deepEqual(cadastrosPrincipais(docs).map(d => d.id), [5, 70]);
});

test('reinício envia só o aviso 2, remove uma vez e registra novembro', async () => {
  const { criarBanco, carregarComStubs } = require('./helpers/fake-db');
  const db = criarBanco({
    'clientes/50': { ...cliente, id: 50, tipo_cliente: 'vip', nome: 'Cliente', telefone: '11999990000' },
    'ciclos_mensalidade_vip/50_2026-11': { status: 'cobrando', avisos_enviados: 1, ultima_data_aviso: '2026-11-30' },
  });
  const collection = db.collection;
  db.collection = name => {
    const col = collection(name);
    const doc = col.doc;
    col.doc = id => {
      const ref = doc(id);
      return { ...ref, create: ref.set };
    };
    return col;
  };
  const mensagens = [], grupo = [];
  const { jobAvisoVip } = carregarComStubs('agendamentos.js', {
    'firebase-admin/firestore': { getFirestore: () => db },
    './mensalidade': { ...require('../mensalidade'), chaveDataSaoPaulo: () => '2026-12-22' },
    './logger': { logger: { info() {}, error(e) { throw new Error(e); } } },
    './mercadopago': { vipChargeId: (id, mes) => id + '_' + mes },
    './uazapi': {
      sendText: async (_, msg) => mensagens.push(msg),
      updateGroupParticipants: async (_, action) => grupo.push(action),
    },
  });
  await jobAvisoVip();
  await jobAvisoVip();
  assert.match(mensagens[0], /11\/2026.*2 de 2/s);
  assert.deepEqual(grupo, ['remove']);
  assert.equal(db.docs.get('clientes/50').removido_grupo_vip_competencia, '2026-11');
  assert.equal(db.docs.get('ciclos_mensalidade_vip/50_2026-11').status, 'removido');
  assert.equal(db.docs.has('ciclos_mensalidade_vip/50_2026-12'), false);
});
