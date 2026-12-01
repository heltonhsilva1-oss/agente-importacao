'use strict';
// Cálculo de status de mensalidade VIP em horário de Brasília — Railway roda
// em UTC, então não dá pra usar new Date().getDate() direto.

function hojeSaoPauloYMD(instante = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const partes = Object.fromEntries(fmt.formatToParts(instante).map(p => [p.type, p.value]));
  return { year: Number(partes.year), month: Number(partes.month), day: Number(partes.day) };
}

// Dias até o vencimento deste mês (negativo = já venceu).
function diasParaVencimento(diaVencimento, hoje = hojeSaoPauloYMD()) {
  const ultimoDiaMes = new Date(Date.UTC(hoje.year, hoje.month, 0)).getUTCDate();
  const diaValido = Math.min(Math.max(Number(diaVencimento) || 1, 1), ultimoDiaMes);
  const vencimentoUtc = Date.UTC(hoje.year, hoje.month - 1, diaValido);
  const hojeUtc = Date.UTC(hoje.year, hoje.month - 1, hoje.day);
  return Math.round((vencimentoUtc - hojeUtc) / (24 * 60 * 60 * 1000));
}

function chaveDataSaoPaulo(hoje = hojeSaoPauloYMD()) {
  return `${hoje.year}-${String(hoje.month).padStart(2, '0')}-${String(hoje.day).padStart(2, '0')}`;
}

// Status real da mensalidade, comparando a data de hoje com o dia de
// vencimento cadastrado. "Paga" só é válida se registrada no mesmo mês/ano
// do vencimento atual — senão um pagamento antigo ficaria válido para sempre.
function statusMensalidadeEfetivo(cliente, hoje = hojeSaoPauloYMD()) {
  // Cliente Free não paga mensalidade: nunca fica vencido nem entra em cobrança.
  if (String(cliente?.tipo_cliente || '').toLowerCase() === 'free') return 'isento';
  const dia = parseInt(cliente?.data_vencimento_mensalidade, 10);
  if (isNaN(dia)) return cliente?.status_mensalidade || 'pendente';

  if (cliente?.status_mensalidade === 'paga') {
    // A competência identifica o vencimento quitado, inclusive pagamento
    // antecipado no mês anterior. Data do pagamento é fallback legado.
    const competencia = String(cliente.mensalidade_competencia_paga || '');
    const referencia = /^\d{4}-(0[1-9]|1[0-2])$/.test(competencia)
      ? competencia : String(cliente.data_pagamento_mensalidade || '').slice(0, 7);
    const [py, pm] = referencia.split('-').map(Number);
    if (py * 12 + pm >= hoje.year * 12 + hoje.month) return 'paga';
  }

  return diasParaVencimento(dia, hoje) < 0 ? 'vencida' : 'pendente';
}

// Indica quando o atendimento já deve aceitar PAGAR/SAIR. No próprio dia do
// vencimento o aviso oferece essas opções, embora o status ainda seja
// "pendente" até o dia seguinte.
function mensalidadeEmCobranca(cliente, hoje = hojeSaoPauloYMD()) {
  const status = statusMensalidadeEfetivo(cliente, hoje);
  if (status === 'paga' || status === 'isento') return false;
  const dia = parseInt(cliente?.data_vencimento_mensalidade, 10);
  return !isNaN(dia) && diasParaVencimento(dia, hoje) <= 0;
}

// O aviso preventivo é enviado três dias antes e já oferece PAGAR. Aceita o
// pagamento nessa mesma janela, sem bloquear os demais fluxos do cliente.
function mensalidadeDisponivelParaPagamento(cliente, hoje = hojeSaoPauloYMD()) {
  const status = statusMensalidadeEfetivo(cliente, hoje);
  if (status === 'paga' || status === 'isento') return false;
  const dia = parseInt(cliente?.data_vencimento_mensalidade, 10);
  if (isNaN(dia)) return false;
  return diasParaVencimento(dia, hoje) <= 3;
}

module.exports = {
  hojeSaoPauloYMD, diasParaVencimento, chaveDataSaoPaulo,
  statusMensalidadeEfetivo, mensalidadeEmCobranca, mensalidadeDisponivelParaPagamento,
};
