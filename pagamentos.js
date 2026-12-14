'use strict';

const { aplicarTotaisConfiaveis } = require('./financeiro-free');

const PAGAMENTO_PENDENTE = 'pendente';
const PAGAMENTO_PAGO = 'pago';

function getStatusPagamento(pedido, tipo) {
  const campo = tipo === 'travessia'
    ? 'pagamento_travessia'
    : tipo === 'comissao_antecipada'
      ? 'pagamento_comissao_antecipada'
      : 'pagamento_comissao';
  if (pedido?.[campo]) return pedido[campo];
  if (tipo === 'comissao_antecipada') return PAGAMENTO_PENDENTE;
  return pedido?.status_pagamento === PAGAMENTO_PAGO ? PAGAMENTO_PAGO : PAGAMENTO_PENDENTE;
}

function arredondarCentavos(valor) {
  return Math.round((Number(valor) || 0) * 100) / 100;
}

function getValorComissaoAntecipada(pedido) {
  const salvo = Number(pedido?.valor_comissao_antecipada_brl);
  if (Number.isFinite(salvo) && salvo >= 0) return arredondarCentavos(salvo);
  const percentual = Number(pedido?.comissao_antecipada_percentual) || 0;
  return arredondarCentavos((Number(pedido?.total_comissao_brl) || 0) * percentual / 100);
}

function getSaldoComissao(pedidoOriginal, cliente = null) {
  const pedido = aplicarTotaisConfiaveis(pedidoOriginal) || pedidoOriginal;
  const total = arredondarCentavos(pedido?.total_comissao_brl);
  const antecipacao = getStatusPagamento(pedido, 'comissao_antecipada') === PAGAMENTO_PAGO
    ? getValorComissaoAntecipada(pedido) : 0;
  const saldo = Math.max(0, arredondarCentavos(total - antecipacao));
  const credito = Math.max(0, Number(cliente?.saldo_comissao_brl) || 0);
  return Math.max(0, arredondarCentavos(saldo - credito));
}

function getCobrancaPendente(pedidoOriginal, cliente = null) {
  if (!pedidoOriginal) return null;
  // Pedido Free: totais recalculados no backend; inconsistente = sem cobrança.
  const pedido = aplicarTotaisConfiaveis(pedidoOriginal);
  if (!pedido) return null;

  if (
    pedido.status === 'aguardando_pgto_travessia' &&
    getStatusPagamento(pedido, 'travessia') !== PAGAMENTO_PAGO
  ) {
    return {
      tipo: 'travessia',
      valor: Math.max(0, arredondarCentavos((Number(pedido.total_travessia_brl) || 0) - (Number(pedido.travessia_parcial_brl) || 0))),
      proximoStatus: 'em_transito',
      campoPagamento: 'pagamento_travessia',
    };
  }

  if (
    pedido.status === 'aguardando_pgto_comissao_antecipada' &&
    getStatusPagamento(pedido, 'comissao_antecipada') !== PAGAMENTO_PAGO
  ) {
    return {
      tipo: 'comissao_antecipada',
      valor: getValorComissaoAntecipada(pedido),
      proximoStatus: 'em_transito',
      campoPagamento: 'pagamento_comissao_antecipada',
    };
  }

  if (
    pedido.status === 'aguardando_pgto_comissao' &&
    getStatusPagamento(pedido, 'comissao') !== PAGAMENTO_PAGO
  ) {
    return {
      tipo: 'comissao',
      valor: getSaldoComissao(pedido, cliente),
      proximoStatus: 'aguardando_etiqueta',
      campoPagamento: 'pagamento_comissao',
    };
  }

  return null;
}

module.exports = {
  PAGAMENTO_PENDENTE,
  PAGAMENTO_PAGO,
  getStatusPagamento,
  getValorComissaoAntecipada,
  getSaldoComissao,
  getCobrancaPendente,
};
