'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  diasParaVencimento, statusMensalidadeEfetivo, mensalidadeEmCobranca,
  mensalidadeDisponivelParaPagamento,
} = require('../mensalidade');
const { mensagemMensalidadeVip } = require('../agendamentos');
const { readFileSync } = require('node:fs');

test('Rebeca paga novembro dia 30 e só entra em cobrança em 30 de dezembro', () => {
  const c = { tipo_cliente: 'vip', status_mensalidade: 'paga', data_pagamento_mensalidade: '2026-11-30', mensalidade_competencia_paga: '2026-11', data_vencimento_mensalidade: 30 };
  for (const day of [1, 2, 26, 29]) assert.equal(mensalidadeEmCobranca(c, { year: 2026, month: 12, day }), false);
  assert.equal(mensalidadeEmCobranca(c, { year: 2026, month: 12, day: 30 }), true);
  assert.equal(statusMensalidadeEfetivo(c, { year: 2026, month: 12, day: 31 }), 'vencida');
});

test('competência antecipada quitada não é cobrada novamente na virada do ano', () => {
  const c = { status_mensalidade: 'paga', data_pagamento_mensalidade: '2026-12-30', mensalidade_competencia_paga: '2027-01', data_vencimento_mensalidade: 1 };
  assert.equal(statusMensalidadeEfetivo(c, { year: 2027, month: 1, day: 2 }), 'paga');
  assert.equal(statusMensalidadeEfetivo(c, { year: 2027, month: 2, day: 2 }), 'vencida');
});

test('cobra durante os dois dias posteriores ao vencimento com PAGAR e SAIR', () => {
  for (const atraso of [-1, -2]) {
    const mensagem = mensagemMensalidadeVip({ nome: 'Cliente', data_vencimento_mensalidade: 12 }, atraso, 50, Math.abs(atraso));
    assert.match(mensagem, /PAGAR/);
    assert.match(mensagem, /SAIR/);
    assert.match(mensagem, /R\$\s*50,00/);
    assert.match(mensagem, /venceu no dia \*12\*/);
    assert.match(mensagem, new RegExp(`aviso \\*${Math.abs(atraso)} de 2\\*`));
    assert.doesNotMatch(mensagem, /vencida há/);
  }
});

test('pagamento do mês anterior não mantém a mensalidade paga', () => {
  const cliente = { status_mensalidade: 'paga', data_pagamento_mensalidade: '2026-09-05', data_vencimento_mensalidade: 5 };
  assert.equal(statusMensalidadeEfetivo(cliente, { year: 2026, month: 10, day: 7 }), 'vencida');
});

test('PAGAR é aceito no próprio dia do vencimento oferecido pelo aviso', () => {
  const cliente = {
    tipo_cliente: 'vip', status_mensalidade: 'paga',
    data_pagamento_mensalidade: '2026-09-09', data_vencimento_mensalidade: 9,
  };
  assert.equal(statusMensalidadeEfetivo(cliente, { year: 2026, month: 10, day: 9 }), 'pendente');
  assert.equal(mensalidadeEmCobranca(cliente, { year: 2026, month: 10, day: 9 }), true);
});

test('PAGAR é aceito nos três dias anteriores em que o aviso oferece pagamento', () => {
  const lucas = {
    tipo_cliente: 'vip', status_mensalidade: 'paga',
    data_pagamento_mensalidade: '2026-08-21', data_vencimento_mensalidade: 15,
  };
  assert.equal(mensalidadeDisponivelParaPagamento(lucas, { year: 2026, month: 10, day: 12 }), true);
  assert.equal(mensalidadeDisponivelParaPagamento(lucas, { year: 2026, month: 10, day: 11 }), false);
});

test('mensalidade paga no mês e cliente Free não entram em cobrança', () => {
  const paga = {
    tipo_cliente: 'vip', status_mensalidade: 'paga',
    data_pagamento_mensalidade: '2026-10-09', data_vencimento_mensalidade: 9,
  };
  assert.equal(mensalidadeEmCobranca(paga, { year: 2026, month: 10, day: 9 }), false);
  assert.equal(mensalidadeEmCobranca({ ...paga, tipo_cliente: 'free', status_mensalidade: 'pendente' },
    { year: 2026, month: 10, day: 10 }), false);
});

test('vencimento 31 é ajustado ao último dia de mês curto', () => {
  assert.equal(diasParaVencimento(31, { year: 2026, month: 2, day: 28 }), 0);
});

test('vencidos antigos iniciam um ciclo persistente de dois avisos', () => {
  const source = readFileSync(require.resolve('../agendamentos'), 'utf8');
  assert.match(source, /ciclos_mensalidade_vip/);
  assert.match(source, /avisos_enviados/);
  assert.match(source, /numeroAviso === 2/);
  assert.match(source, /setTimeout\(\(\) => r\(jobAvisoVip\), 5000\)/);
});

