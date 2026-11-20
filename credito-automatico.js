'use strict';
const { FieldValue } = require('firebase-admin/firestore');
const { getCobrancaPendente, getStatusPagamento } = require('./pagamentos');

async function compensarCredito(db, id) {
  const ids = [...new Set([String(id), Number(id)].filter(x => typeof x === 'string' || Number.isFinite(x)))];
  return db.runTransaction(async tx => {
    const clientes = await tx.get(db.collection('clientes').where('id', 'in', ids));
    if (clientes.size !== 1) return;
    const cliente = clientes.docs[0];
    const inicial = Math.round(Number(cliente.data().saldo_comissao_brl) * 100);
    if (!(inicial > 0)) return;
    const charges = await tx.get(db.collection('cobrancas_pix').where('cliente_id', 'in', ids));
    if (charges.docs.some(d => d.data().tipo === 'comissao' && ['pendente','criando','erro'].includes(d.data().status))) return;
    const pedidos = await tx.get(db.collection('pedidos').where('cliente_id', 'in', ids));
    const viagens = new Map();
    for (const doc of pedidos.docs.sort((a,b) => Number(a.data().id) - Number(b.data().id))) {
      const p = doc.data();
      if (p.status !== 'aguardando_pgto_comissao' || p.apreensao?.registrada || p.viagem_id == null) continue;
      const valor = Math.round(getCobrancaPendente(p)?.valor * 100);
      if (!(valor > 0)) continue;
      const chave = String(p.viagem_id);
      if (!viagens.has(chave)) viagens.set(chave, []);
      viagens.get(chave).push({doc, valor});
    }
    let saldo = inicial;
    for (const itens of viagens.values()) {
      const total = itens.reduce((s,i) => s + i.valor, 0);
      if (total > saldo) break;
      for (const {doc, valor} of itens) {
        tx.update(doc.ref, { pagamento_comissao: 'pago', status: 'aguardando_etiqueta',
          status_pagamento: getStatusPagamento(doc.data(), 'travessia') === 'pago' ? 'pago' : 'pendente',
          credito_comissao_aplicado_brl: valor / 100, credito_compensado_em: FieldValue.serverTimestamp() });
      }
      saldo -= total;
    }
    if (saldo !== inicial) tx.update(cliente.ref, { saldo_comissao_brl: saldo / 100 });
  });
}
module.exports = { compensarCredito };
