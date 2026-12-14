'use strict';

process.env.NOTAS_CONFIRMACAO_MS = '25'; // confirmação agrupada rápida nos testes

const test = require('node:test');
const assert = require('node:assert/strict');
const { carregarComStubs } = require('./helpers/fake-db');

const OPERADOR = '5511995715042';
const CLIENTE = '5511911112222';
const silencio = { logger: { info() {}, warn() {}, error() {} } };

function data(dias) {
  return new Date(Date.now() + dias * 86400000).toISOString().slice(0, 10);
}

// `extracao` pode ser um objeto (mesma leitura para toda foto) ou uma função
// (url) => leitura, para simular fotos diferentes.
function montar({ extracao, pedidosAtivos = [], viagem, idadeConversaMs = 0 } = {}) {
  const enviados = [];
  const rascunhos = [];
  let conversa = null;
  const stubFirestore = {
    getConversa: async () => (conversa ? { ...structuredClone(conversa), ultima_atividade: Date.now() - idadeConversaMs } : null),
    setConversa: async (_p, c) => { conversa = structuredClone(c); },
    clearConversa: async () => { conversa = null; },
    findClienteByWhatsapp: async () => ({ id: 1, nome: 'Ana', tipo_cliente: 'free' }),
    getClientesAtivos: async () => [],
    getPedidosAtivos: async () => pedidosAtivos,
    getPedidosPendentes: async () => [],
    getPendentesPagamento: async () => [],
    reservarPendente: async () => null, finalizarPendente: async () => {}, devolverPendenteFila: async () => {},
    confirmarPagamentoPedido: async () => ({}),
    appendHistorico: () => {}, getHistorico: async () => [],
    criarRascunhoPedido: async d => { rascunhos.push(d); return `r${rascunhos.length}`; },
    getConfiguracoes: async () => ({
      horarioCorte: '23:59', diaCorte: 6,
      lojasPadronizadas: [{ id: 'atn', nomeOficial: 'ATN', aliases: ['atn'] }],
    }),
    getViagens: async () => [viagem ?? {
      id: 1, status: 'em_andamento', data_saida: data(-1), data_retorno: data(5),
    }],
  };
  const menu = carregarComStubs('menu.js', {
    './logger': silencio,
    './claude': {
      responder: async () => null, detectarIntencao: async () => 0,
      extrairProdutosNota: async (url) => (typeof extracao === 'function' ? extracao(url) : extracao),
    },
    './nota-storage': { salvarNotaRecebida: async () => ({ url: 'https://arquivo/nota.jpg' }) },
    './firestore': stubFirestore,
    './uazapi': { sendText: async (phone, texto) => { enviados.push([phone, texto]); } },
    './pagamentos': { getCobrancaPendente: () => null },
    './portal-access': { buildPortalLink: () => 'https://portal' },
  });
  return { menu, enviados, rascunhos, conversa: () => conversa };
}

const esperar = async (cond) => { for (let i = 0; i < 200 && !cond(); i += 1) await new Promise(r => setTimeout(r, 5)); };
const cliente = enviados => enviados.filter(([p]) => p === CLIENTE).map(([, t]) => t);
const foto = (t, n = 1) => t.menu.handleMessage(CLIENTE, 'image', '', `https://midia/${n}`, 'image/jpeg');
const texto = (t, x) => t.menu.handleMessage(CLIENTE, 'text', x, null, null);
const perguntando = t => t.conversa()?.dados?.perguntando ?? null;

const ARQUIVO = { buffer: Buffer.from('x'), mimeType: 'image/jpeg' };
const PRODUTOS = [
  { descricao: 'iPhone', quantidade: 1, valor_unitario_usd: 500 },
  { descricao: 'Capa', quantidade: 2, valor_unitario_usd: 5 },
];
const LEU_TUDO = { produtos: PRODUTOS, loja: 'atn', vendedor: 'João', arquivo: ARQUIVO };
const SO_LOJA = { produtos: PRODUTOS, loja: 'Star Company', vendedor: null, arquivo: ARQUIVO };
const SO_VENDEDOR = { produtos: PRODUTOS, loja: null, vendedor: 'Maria', arquivo: ARQUIVO };
const NADA = { produtos: PRODUTOS, loja: null, vendedor: null, arquivo: ARQUIVO };

// ── uma nota ─────────────────────────────────────────────────────────────────

test('mesmo lendo loja e vendedor, confirma a loja com o cliente', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  const msgs = cliente(t.enviados);
  assert.match(msgs[0], /Recebi sua nota ✅ Já estou lendo/);
  assert.match(msgs[1], /Identifiquei o vendedor como \*João\*/);
  assert.match(msgs[1], /qual é o \*nome da loja\*/);
  await texto(t, 'atn');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].nome_loja, 'ATN'); // padronizada pelas regras de loja
  assert.equal(t.rascunhos[0].nome_vendedor, 'João');
  assert.equal(t.rascunhos[0].extracao_status, 'ok');
  assert.equal(t.rascunhos[0].produtos.length, 2);
  assert.ok(t.enviados.some(([p, x]) => p === OPERADOR && /Loja: ATN/.test(x)));
});

test('não leu nem loja nem vendedor: pergunta os dois numa mensagem só', async () => {
  const t = montar({ extracao: NADA });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  assert.match(cliente(t.enviados).at(-1), /Qual é o \*nome da loja\*/);
  assert.equal(t.rascunhos.length, 0, 'aguarda a resposta');

  await texto(t, 'atn - João');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.match(cliente(t.enviados).at(-1), /Anotei ✅ Nota 1: \*ATN\* · João/);
  assert.equal(t.rascunhos[0].nome_loja, 'ATN');
  assert.equal(t.rascunhos[0].nome_vendedor, 'João');
  assert.equal(t.rascunhos[0].produtos.length, 2, 'usa a leitura dos produtos já feita');
});

test('formatos aceitos quando precisa perguntar os dois', async () => {
  for (const [entrada, loja, vendedor] of [
    ['Star Company, Maria', 'Star Company', 'Maria'],
    ['Star Company / Maria Silva', 'Star Company', 'Maria Silva'],
    ['Star Company\nMaria', 'Star Company', 'Maria'],
    ['Star Company', 'Star Company', ''],
  ]) {
    const t = montar({ extracao: NADA });
    await foto(t);
    await esperar(() => perguntando(t) === 1);
    await texto(t, entrada);
  await texto(t, '5,25');
    await esperar(() => t.rascunhos.length === 1);
    assert.equal(t.rascunhos[0].nome_loja, loja, entrada);
    assert.equal(t.rascunhos[0].nome_vendedor, vendedor, entrada);
  }
});

test('ignora a loja lida e pede loja e vendedor quando não identificou o vendedor', async () => {
  const t = montar({ extracao: SO_LOJA });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  assert.match(cliente(t.enviados).at(-1), /Qual é o \*nome da loja\*/);
  await texto(t, 'Star Company - Carlos');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].nome_loja, 'Star Company');
  assert.equal(t.rascunhos[0].nome_vendedor, 'Carlos');
});

test('leu só o vendedor: pergunta apenas a loja', async () => {
  const t = montar({ extracao: SO_VENDEDOR });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  assert.match(cliente(t.enviados).at(-1), /Identifiquei o vendedor como \*Maria\*/);
  assert.match(cliente(t.enviados).at(-1), /qual é o \*nome da loja\*/);
  await texto(t, 'atn');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].nome_loja, 'ATN');
  assert.equal(t.rascunhos[0].nome_vendedor, 'Maria');
});

test('resposta sem sentido pede de novo', async () => {
  const t = montar({ extracao: NADA });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'x');
  assert.match(cliente(t.enviados).at(-1), /Não entendi/);
  assert.equal(perguntando(t), 1);
});

// ── várias notas de uma vez ──────────────────────────────────────────────────

test('3 fotos de uma vez: confirma a loja de cada uma, na ordem, sem perder notas', async () => {
  const lojas = { 'https://midia/1': ['atn', 'João'], 'https://midia/2': ['Star Company', 'Maria'], 'https://midia/3': ['atn', 'Pedro'] };
  const t = montar({ extracao: url => ({ produtos: PRODUTOS, loja: lojas[url][0], vendedor: lojas[url][1], arquivo: ARQUIVO }) });
  await Promise.all([foto(t, 1), foto(t, 2), foto(t, 3)]);
  await esperar(() => perguntando(t) === 1);
  assert.match(cliente(t.enviados).at(-1), /Nota 1: identifiquei o vendedor como \*João\*/);
  await texto(t, 'atn');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 2);
  await texto(t, 'Star Company');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 3);
  await texto(t, 'atn');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 3);

  const msgs = cliente(t.enviados);
  assert.match(msgs[0], /Recebi 3 notas ✅ Já estou lendo/);
  assert.deepEqual(t.rascunhos.map(r => r.nome_vendedor).sort(), ['João', 'Maria', 'Pedro']);
  assert.deepEqual(t.rascunhos.map(r => r.nome_loja), ['ATN', 'Star Company', 'ATN']);
  assert.equal(t.conversa().dados.pendentes.length, 0);
});

test('3 fotos: pergunta loja para todas e permite informar vendedor quando ele não foi lido', async () => {
  const leituras = { 'https://midia/1': LEU_TUDO, 'https://midia/2': NADA, 'https://midia/3': { ...LEU_TUDO, vendedor: 'Pedro' } };
  const t = montar({ extracao: url => leituras[url] });
  await Promise.all([foto(t, 1), foto(t, 2), foto(t, 3)]);
  await esperar(() => perguntando(t) === 1);

  const msgs = cliente(t.enviados);
  assert.match(msgs[0], /Recebi 3 notas/);
  assert.match(msgs.at(-1), /Nota 1: identifiquei o vendedor como \*João\*/);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 2);
  assert.match(cliente(t.enviados).at(-1), /Nota 2: qual é o \*nome da loja\*/);
  await texto(t, 'Star Company - Maria');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 3);
  await texto(t, 'Outra');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 3);
  assert.deepEqual(t.rascunhos.map(r => r.nome_loja), ['ATN', 'Star Company', 'Outra']);
  assert.match(cliente(t.enviados).at(-1), /PRONTO/);
});

test('3 fotos sem dados: pergunta uma nota por vez, na ordem', async () => {
  const t = montar({ extracao: NADA });
  await Promise.all([foto(t, 1), foto(t, 2), foto(t, 3)]);
  await esperar(() => perguntando(t) === 1);
  assert.match(cliente(t.enviados).at(-1), /Nota 1: qual é o \*nome da loja\*/);

  await texto(t, 'atn - João');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 2);
  assert.match(cliente(t.enviados).at(-1), /Nota 2: qual é o \*nome da loja\*/);
  assert.equal(t.rascunhos.length, 1);

  await texto(t, 'Star Company - Maria');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 3);
  await texto(t, 'Outra - Pedro');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 3);
  assert.deepEqual(t.rascunhos.map(r => r.nome_loja), ['ATN', 'Star Company', 'Outra']);
  assert.match(cliente(t.enviados).at(-1), /PRONTO/);
});

test('foto nova durante uma pergunta é aceita (não é descartada)', async () => {
  const leituras = { 'https://midia/1': NADA, 'https://midia/2': LEU_TUDO };
  const t = montar({ extracao: url => leituras[url] });
  await foto(t, 1);
  await esperar(() => perguntando(t) === 1);
  await foto(t, 2);
  await esperar(() => t.conversa()?.dados?.pendentes?.length === 2);
  assert.equal(perguntando(t), 1, 'a pergunta da nota 1 continua valendo');
  assert.equal(t.conversa().dados.count, 2);
  await texto(t, 'Star Company - Maria');
  await texto(t, '5,25');
  await esperar(() => perguntando(t) === 2);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 2);
});

test('PRONTO enquanto ainda lê: confirma a loja antes de fechar', async () => {
  let liberar;
  const lenta = new Promise(r => { liberar = r; });
  const t = montar({ extracao: async () => { await lenta; return LEU_TUDO; } });
  await foto(t);
  await texto(t, 'PRONTO');
  assert.match(cliente(t.enviados).at(-1), /Assim que eu terminar de ler/);
  liberar();
  await esperar(() => perguntando(t) === 1);
  assert.match(cliente(t.enviados).at(-1), /qual é o \*nome da loja\*/);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => t.conversa() === null);
  assert.equal(t.rascunhos.length, 1);
  assert.match(cliente(t.enviados).at(-1), /Recebemos 1 nota nesta retirada/);
});

test('PRONTO depois de registrar tudo encerra com a contagem', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await foto(t, 1);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  await foto(t, 2);
  await esperar(() => perguntando(t) === 2);
  await texto(t, 'Star Company');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 2);
  assert.ok(cliente(t.enviados).some(x => /Recebi mais uma nota ✅/.test(x)));
  await texto(t, 'PRONTO');
  assert.match(cliente(t.enviados).at(-1), /Recebemos 2 notas/);
  assert.equal(t.conversa(), null);
});

test('PRONTO no meio de uma pergunta insiste na pergunta', async () => {
  const t = montar({ extracao: NADA });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'pronto');
  assert.match(cliente(t.enviados).at(-1), /Antes de finalizar/);
  assert.notEqual(t.conversa(), null);
});

// ── problemas de leitura e situações especiais ───────────────────────────────

test('leitura sem produtos: pergunta loja/vendedor e avisa que a equipe confere', async () => {
  const t = montar({ extracao: { produtos: [], loja: null, vendedor: null, arquivo: ARQUIVO } });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN - João');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1 && cliente(t.enviados).some(x => /não consegui ler os produtos/.test(x)));
  assert.equal(t.rascunhos[0].extracao_status, 'parcial');
});

test('formato não suportado: pede reenvio', async () => {
  const t = montar({ extracao: { erro: 'formato_nao_suportado', sniffed: 'video/mp4' } });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => cliente(t.enviados).some(x => /reenvie em formato JPG, PNG ou PDF/.test(x)));
});

test('depois do corte da viagem a foto não vira nota', async () => {
  const dataRetorno = data(-3);
  const [, mesRetorno, diaRetorno] = dataRetorno.split('-');
  const t = montar({
    extracao: LEU_TUDO,
    viagem: { id: 1, status: 'em_andamento', data_saida: data(-10), data_retorno: dataRetorno },
  });
  await foto(t);
  assert.match(
    cliente(t.enviados)[0],
    new RegExp(`Esta viagem terminou em ${diaRetorno}/${mesRetorno}, então não estamos mais recebendo notas`),
  );
  assert.equal(t.rascunhos.length, 0);
});

test('pedido esperando etiqueta não descarta a nota enviada fora de um fluxo ativo', async () => {
  const lidas = [];
  const t = montar({ extracao: url => { lidas.push(url); return LEU_TUDO; }, pedidosAtivos: [{ id: 9, status: 'aguardando_etiqueta' }] });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  assert.deepEqual(lidas, ['https://midia/1']);
  assert.ok(!cliente(t.enviados).some(x => /Pode enviar a foto, print ou PDF/.test(x)));
  await texto(t, 'Pronto');
  assert.equal(perguntando(t), 1, 'PRONTO não descarta a nota que precisa de confirmação');
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].extracao_status, 'ok');
});

test('sem menu, qualquer contato fora de etapa orienta o envio da nota', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await texto(t, '1');
  assert.match(cliente(t.enviados)[0], /Pode enviar a foto, print ou PDF/);
  assert.match(cliente(t.enviados)[0], /vou pedir o \*nome da loja\*/);
  assert.equal(t.conversa().estado, 'flow1_notas');
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].nome_loja, 'ATN');
});

test('PRONTO sem notas só cancela; texto solto lembra de mandar a foto', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await texto(t, '1');
  await texto(t, 'oi?');
  assert.match(cliente(t.enviados).at(-1), /envie a foto, print ou PDF/);
  await texto(t, 'pronto');
  assert.match(cliente(t.enviados).at(-1), /Tudo bem/);
  assert.equal(t.conversa(), null);
});

test('cliente some: mantém notas incompletas sem liberar para conferência', async () => {
  const t = montar({ extracao: NADA, idadeConversaMs: 20 * 60 * 1000 });
  await Promise.all([foto(t, 1), foto(t, 2)]);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  await texto(t, 'menu');
  assert.equal(t.rascunhos.length, 0);
  assert.equal(t.conversa().dados.pendentes.length, 2);
  assert.equal(t.conversa().dados.pendentes[0].fase, 'aguardando_cotacao');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].cotacao_dolar, 5.25);
});

test('cotação obrigatória rejeita encerramento e valores inválidos', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  for (const valor of ['NÃO SEI', 'PRONTO', '0', '-5', '5,2,5', 'Infinity', '5 reais']) {
    await texto(t, valor);
    assert.equal(t.rascunhos.length, 0, valor);
    assert.equal(t.conversa().dados.pendentes[0].fase, 'aguardando_cotacao');
    assert.match(cliente(t.enviados).at(-1), /cotação é obrigatória/);
  }
  await texto(t, 'R$ 5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].cotacao_dolar, 5.25);
  assert.equal(t.rascunhos[0].cotacao_origem, 'cliente');
});

test('cada nota mantém sua cotação mesmo recebendo fotos durante a pergunta', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await foto(t, 1);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  await foto(t, 2);
  await esperar(() => cliente(t.enviados).at(-1)?.includes('nota anterior'));
  assert.match(cliente(t.enviados).at(-1), /cotação.*nota 1 da loja ATN/i);
  assert.equal(t.rascunhos.length, 0);
  await texto(t, '5.1234');
  await esperar(() => perguntando(t) === 2);
  await texto(t, 'ATN');
  await texto(t, '6,10');
  await esperar(() => t.rascunhos.length === 2);
  assert.deepEqual(t.rascunhos.map(r => r.cotacao_dolar), [5.1234, 6.1]);
});

// ── cumprimento ──────────────────────────────────────────────────────────────

test('"oi" de cliente cadastrado convida diretamente a enviar a nota', async () => {
  for (const saudacao of ['oi', 'Oi!', 'oiiii', 'Olá', 'bom dia', 'Boa tarde!', 'ola, tudo bem?', 'e aí', 'Opa tudo bem']) {
    const t = montar({ extracao: LEU_TUDO });
    await texto(t, saudacao);
    const resposta = cliente(t.enviados).at(-1);
    assert.match(resposta, /Olá, Ana! 👋 Pode enviar sua nota fiscal por aqui \(foto, print ou PDF\)/, saudacao);
    assert.doesNotMatch(resposta, /1️⃣|Enviar nota fiscal|Ver status/, `${saudacao}: sem o menu`);
  }
});

test('depois do "oi", a foto da nota funciona normalmente', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await texto(t, 'oi');
  await foto(t);
  await esperar(() => perguntando(t) === 1);
  await texto(t, 'ATN');
  await texto(t, '5,25');
  await esperar(() => t.rascunhos.length === 1);
  assert.equal(t.rascunhos[0].nome_loja, 'ATN');
});

test('"menu" e texto livre direcionam ao recebimento de notas sem mostrar opções', async () => {
  const t = montar({ extracao: LEU_TUDO });
  await texto(t, 'menu');
  assert.match(cliente(t.enviados).at(-1), /Pode enviar a foto, print ou PDF/);
  assert.doesNotMatch(cliente(t.enviados).at(-1), /1️⃣|Ver status do pedido/);
  const t2 = montar({ extracao: LEU_TUDO });
  await texto(t2, 'oi, quanto eu devo?');
  assert.match(cliente(t2.enviados).at(-1), /Pode enviar a foto, print ou PDF/);
  assert.doesNotMatch(cliente(t2.enviados).at(-1), /1️⃣|Ver status do pedido/);
});

test('"oi" depois do corte da viagem avisa que não aceita mais notas', async () => {
  const dataRetorno = data(-3);
  const [, mesRetorno, diaRetorno] = dataRetorno.split('-');
  const t = montar({
    extracao: LEU_TUDO,
    viagem: { id: 1, status: 'em_andamento', data_saida: data(-10), data_retorno: dataRetorno },
  });
  await texto(t, 'oi');
  const resposta = cliente(t.enviados).at(-1);
  assert.match(resposta, new RegExp(`Olá, Ana! 👋 Esta viagem terminou em ${diaRetorno}/${mesRetorno}`));
  assert.doesNotMatch(resposta, /Pode enviar sua nota/);
});

test('"oi" com etiqueta pendente não exibe menu de opções', async () => {
  const t = montar({ extracao: LEU_TUDO, pedidosAtivos: [{ id: 9, status: 'aguardando_etiqueta' }] });
  await texto(t, 'oi');
  assert.doesNotMatch(cliente(t.enviados).at(-1) || '', /1️⃣|Ver status do pedido/);
});
