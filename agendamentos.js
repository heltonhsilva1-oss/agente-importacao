'use strict';
// Cron jobs com node-cron

const { competenciaAnterior, quitada, cadastrosPrincipais } = require('./ciclo-vip');
const cron = require('node-cron');
const { getFirestore } = require('firebase-admin/firestore');
const { logger } = require('./logger');
const { sendText, updateGroupParticipants } = require('./uazapi');
const { buildPortalLink } = require('./portal-access');
const {
  getMensagensProcessaveis,
  claimScheduledMessage,
  completeScheduledMessage,
  failScheduledMessage,
} = require('./firestore');
const { chaveDataSaoPaulo, diasParaVencimento, statusMensalidadeEfetivo } = require('./mensalidade');
const { getSaldoComissao } = require('./pagamentos');
const { reenviarFalhasViagemFree } = require('./aviso-viagem-free');
const { protegerRotina } = require('./alertas');
const { rodarBackupDiario } = require('./backup');
const { processOrderWebhook, vipChargeId } = require('./mercadopago');
const { aplicarConversao, getTipoCliente, grupoVipJid } = require('./tipo-cliente');

const OPERATOR_PHONE = process.env.OPERATOR_PHONE || '5511995715042';
const PORTAL_URL     = process.env.PORTAL_URL     || 'https://minhaimportacao-5442a.web.app/portal';
const TZ = 'America/Sao_Paulo';

function fmtCur(v) {
  return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function clienteToWhatsapp(c) {
  if (!c?.telefone) return null;
  const d = c.telefone.replace(/\D/g, '');
  return d.length >= 10 ? (d.startsWith('55') ? d : `55${d}`) : null;
}

function diasNoStatus(pedido) {
  const hist = (pedido.historico_status || []).filter(h => h.status === pedido.status);
  const ultimo = hist[hist.length - 1];
  if (!ultimo?.data) return 999;
  const [d, m, y] = (ultimo.data || '').split('/');
  if (!y) return 999;
  const dt = new Date(`${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`);
  return (Date.now() - dt.getTime()) / (1000 * 60 * 60 * 24);
}

// Busca pedidos por status com dados do cliente
async function getPedidosComCliente(status) {
  const db = getFirestore();
  const snap = await db.collection('pedidos').where('status', '==', status).get();
  const resultado = [];
  for (const doc of snap.docs) {
    const p = doc.data();
    const cSnap = await db.collection('clientes').where('id', '==', Number(p.cliente_id)).limit(1).get();
    if (cSnap.empty) continue;
    const cliente = cSnap.docs[0].data();
    const phone   = clienteToWhatsapp(cliente);
    if (!phone) continue;
    resultado.push({ pedido: p, cliente, phone });
  }
  return resultado;
}

// ── Lembretes TRAVESSIA — seg a qui às 9h ────────────────────────────────────
async function jobLembreteTravessia() {
  logger.info('[agend] Lembrete travessia');
  const itens = await getPedidosComCliente('aguardando_pgto_travessia');
  for (const { pedido: p, cliente, phone } of itens) {
    if (diasNoStatus(p) < 1) continue;
    const msg =
      `Olá ${cliente.nome}! Você tem a taxa de travessia pendente: *${fmtCur(p.total_travessia_brl || 0)}*\n\n` +
      `Pague até sexta-feira ao meio-dia* para garantir o embarque.\n` +
      `Pague pelo portal (confirmação automática): ${buildPortalLink(PORTAL_URL, phone)}`;
    await sendText(phone, msg, true);
    logger.info(`[agend] Lembrete travessia → ${cliente.nome}`);
  }
}

// ── Alerta URGENTE TRAVESSIA — sexta às 9h ───────────────────────────────────
async function jobAlertaUrgenteTravessia() {
  logger.info('[agend] Alerta urgente travessia (sexta)');
  const itens = await getPedidosComCliente('aguardando_pgto_travessia');
  for (const { pedido: p, cliente, phone } of itens) {
    const msg =
      `ULTIMO DIA, ${cliente.nome}!*\n\n` +
      `A taxa de travessia de *${fmtCur(p.total_travessia_brl || 0)}* precisa ser paga *até hoje ao meio-dia*.\n\n` +
      `Após esse horário sua mercadoria ficará para a próxima viagem.\n` +
      `Pague pelo portal (confirmação automática): ${buildPortalLink(PORTAL_URL, phone)}`;
    await sendText(phone, msg, true);
    logger.info(`[agend] Alerta urgente travessia → ${cliente.nome}`);
  }
}

// ── Corte TRAVESSIA — sexta ao meio-dia: lista para o operador ───────────────
async function jobCorteTravessia() {
  logger.info('[agend] Corte travessia — sexta meio-dia');
  const itens = await getPedidosComCliente('aguardando_pgto_travessia');
  if (!itens.length) return;
  const lista = itens.map(({ pedido: p, cliente }) =>
    `• Pedido #${p.id} — ${cliente.nome} (${fmtCur(p.total_travessia_brl || 0)})`
  ).join('\n');
  await sendText(OPERATOR_PHONE,
    `Sem pagamento de travessia — ficam para a próxima viagem:*\n\n${lista}`, true);
}

// ── Lembretes COMISSÃO — diário às 9h ────────────────────────────────────────
async function jobLembreteComissao() {
  logger.info('[agend] Lembrete comissão');
  const itens = await getPedidosComCliente('aguardando_pgto_comissao');
  for (const { pedido: p, cliente, phone } of itens) {
    if (diasNoStatus(p) < 1) continue;
    const msg =
      `Olá ${cliente.nome}! Você tem a comissão pendente: *${fmtCur(getSaldoComissao(p))}*\n\n` +
      `Pague até segunda-feira* para garantir o envio da sua mercadoria.\n` +
      `Pague pelo portal (confirmação automática): ${buildPortalLink(PORTAL_URL, phone)}`;
    await sendText(phone, msg, true);
    logger.info(`[agend] Lembrete comissão → ${cliente.nome}`);
  }
}

// ── Alerta URGENTE COMISSÃO — segunda às 8h ───────────────────────────────────
async function jobAlertaUrgenteComissao() {
  logger.info('[agend] Alerta urgente comissão (segunda)');
  const itens = await getPedidosComCliente('aguardando_pgto_comissao');
  for (const { pedido: p, cliente, phone } of itens) {
    const msg =
      `ULTIMO DIA, ${cliente.nome}!*\n\n` +
      `A comissão de *${fmtCur(getSaldoComissao(p))}* precisa ser paga *hoje*.\n\n` +
      `Pedidos sem pagamento hoje ficam para a próxima data de envio.\n` +
      `Pague pelo portal (confirmação automática): ${buildPortalLink(PORTAL_URL, phone)}`;
    await sendText(phone, msg, true);
    logger.info(`[agend] Alerta urgente comissão → ${cliente.nome}`);
  }
}

// ── Corte COMISSÃO — segunda ao meio-dia: lista para o operador ──────────────
async function jobCorteComissao() {
  logger.info('[agend] Corte comissão — segunda meio-dia');
  const itens = await getPedidosComCliente('aguardando_pgto_comissao');
  if (!itens.length) return;
  const lista = itens.map(({ pedido: p, cliente }) =>
    `• Pedido #${p.id} — ${cliente.nome} (${fmtCur(getSaldoComissao(p))})`
  ).join('\n');
  await sendText(OPERATOR_PHONE,
    `Sem pagamento de comissão — ficam para a próxima data:*\n\n${lista}`, true);
}

function mensagemMensalidadeVip(c, diffDias, valor, numeroAviso = null) {
  const valorTexto = Number(valor) > 0 ? ` no valor de *${fmtCur(valor)}*` : '';
  if (diffDias === 3) return `Olá ${c.nome}! Sua mensalidade VIP vence em 3 dias${valorTexto}.\n\nResponda *PAGAR* para receber os dados de pagamento ou *SAIR* se não quiser continuar no grupo VIP.`;
  if (diffDias === 0) return `Olá ${c.nome}! Sua mensalidade VIP vence hoje${valorTexto}.\n\nResponda *PAGAR* para receber os dados de pagamento ou *SAIR* se não quiser continuar no grupo VIP.`;
  const vencimento = c.data_vencimento_mensalidade ? ` venceu no dia *${c.data_vencimento_mensalidade}*` : ' está vencida';
  const ciclo = numeroAviso ? `\nEste é o aviso *${numeroAviso} de 2* desta mensalidade.` : '';
  return `Olá ${c.nome}! Sua mensalidade VIP${vencimento}${valorTexto}.${ciclo}\n\nResponda *PAGAR* para regularizar ou *SAIR* se não quiser continuar no grupo VIP.`;
}

// ── Aviso VIP: 3 dias antes, no vencimento e nos 2 dias seguintes ─────────
async function jobAvisoVip() {
  logger.info('[agend] Aviso de VIP vencendo/vencida');
  const db = getFirestore();
  const [snap, configSnap] = await Promise.all([
    db.collection('clientes').get(), db.collection('configuracoes').doc('global').get(),
  ]);
  const valor = configSnap.exists ? configSnap.data().valorMensalidadeVIP : 0;
  const dataHoje = chaveDataSaoPaulo();
  for (const doc of cadastrosPrincipais(snap.docs)) {
    const c = doc.data();
    // Free não tem mensalidade; removidos por inadimplência já viraram Free.
    if (c.ativo === false || getTipoCliente(c) === 'free' || c.status_vip === 'removido_inadimplencia' || statusMensalidadeEfetivo(c) === 'paga') continue;
    const diaVenc = parseInt(c.data_vencimento_mensalidade, 10);
    if (isNaN(diaVenc)) continue;
    const phone = clienteToWhatsapp(c);
    if (!phone) continue;
    const anterior = await competenciaAnterior(db, doc.id, c, dataHoje);
    const competencia = anterior || dataHoje.slice(0, 7);
    const diffDias = anterior ? -1 : diasParaVencimento(diaVenc);
    if (quitada(c, competencia)) continue;
    if (diffDias <= 0 || diffDias === 3) {
      const pix = await db.collection('cobrancas_pix').doc(vipChargeId(doc.id, competencia)).get();
      if (pix.data()?.status === 'pago') continue;
    }

    let numeroAviso = null;
    let cicloRef = null;
    if (diffDias < 0) {
      cicloRef = db.collection('ciclos_mensalidade_vip').doc(`${doc.id}_${competencia}`);
      numeroAviso = await db.runTransaction(async tx => {
        const cicloSnap = await tx.get(cicloRef);
        const ciclo = cicloSnap.exists ? cicloSnap.data() : {};
        if (ciclo.status === 'removido' || ciclo.ultima_data_aviso === dataHoje) return null;
        const enviados = Number(ciclo.avisos_enviados || 0);
        if (enviados >= 2) return 3; // tenta novamente a remoção que falhou
        tx.set(cicloRef, {
          cliente_doc_id: doc.id, cliente_id: c.id ?? doc.id, competencia,
          iniciado_em: ciclo.iniciado_em || new Date(), ultima_data_aviso: dataHoje,
          avisos_enviados: enviados + 1, status: 'cobrando', atualizado_em: new Date(),
        }, { merge: true });
        return enviados + 1;
      });
      if (numeroAviso === null) continue;
      if (numeroAviso > 2) {
        await removerVipInadimplente({ db, doc, cliente: c, phone, dataHoje, competencia })
          .catch(error => logger.error('[agend] Falha na remoção VIP ' + doc.id + ': ' + error.message));
        continue;
      }
    } else if (![3, 0].includes(diffDias)) continue;

    const avisoRef = db.collection('avisos_mensalidade_vip').doc(`${doc.id}_${dataHoje}`);
    try {
      await avisoRef.create({ cliente_id: c.id ?? doc.id, data: dataHoje, tipo: diffDias < 0 ? 'vencida' : 'preventivo', criado_em: new Date() });
    } catch (error) {
      if (error.code === 6 || error.code === 'already-exists') continue;
      logger.error(`[agend] Falha na cobrança VIP de ${c.nome}: ${error.message}`);
      continue;
    }
    try {
      // O pagamento ou o vencimento podem mudar desde a leitura inicial.
      // Não envia uma cobrança calculada sobre um cadastro desatualizado.
      const atualizado = (await doc.ref.get()).data();
      if (!atualizado || atualizado.ativo === false || getTipoCliente(atualizado) === 'free'
        || quitada(atualizado, competencia) || statusMensalidadeEfetivo(atualizado) === 'paga'
        || Number(atualizado.data_vencimento_mensalidade) !== diaVenc) {
        await avisoRef.delete();
        continue;
      }
      const mensagem = mensagemMensalidadeVip(c, diffDias, valor, numeroAviso);
      const referencia = competencia.split('-').reverse().join('/');
      await sendText(phone, anterior ? 'Mensalidade VIP de ' + referencia + '\n' + mensagem : mensagem, true);
      await avisoRef.update({ status: 'enviado', competencia, enviado_em: new Date(), formato: 'ciclo_v2', numero_aviso: numeroAviso });
      logger.info(`[agend] Aviso VIP (${numeroAviso || diffDias}) → ${c.nome}`);

      // Depois do segundo dia, consulta o Mercado Pago uma última vez antes de
      // retirar. Assim um webhook atrasado nunca causa remoção indevida.
      if (numeroAviso === 2) {
        // Uma falha na remoção não desfaz o aviso já enviado.
        await removerVipInadimplente({ db, doc, cliente: c, phone, dataHoje, competencia })
          .catch(error => logger.error('[agend] Falha na remoção VIP ' + doc.id + ': ' + error.message));
      }
    } catch (error) {
      await avisoRef.delete().catch(() => {});
      if (cicloRef && numeroAviso >= 1 && numeroAviso <= 2) {
        await db.runTransaction(async tx => {
          const snapCiclo = await tx.get(cicloRef);
          const ciclo = snapCiclo.data();
          if (ciclo?.ultima_data_aviso === dataHoje && Number(ciclo.avisos_enviados) === numeroAviso) {
            tx.set(cicloRef, {
              avisos_enviados: Math.max(0, numeroAviso - 1), ultima_data_aviso: null,
              ultimo_erro: String(error.message || error).slice(0, 300), atualizado_em: new Date(),
            }, { merge: true });
          }
        }).catch(() => {});
      }
      logger.error(`[agend] Falha na cobrança VIP de ${c.nome}: ${error.message}`);
      continue;
    }
  }
}

// Corrige apenas os avisos enviados hoje pelo formato antigo. A marca no
// próprio aviso impede que a correção seja repetida em outro reinício.
async function jobCorrigirAvisosVipHoje() {
  const db = getFirestore();
  const dataHoje = chaveDataSaoPaulo();
  const avisos = await db.collection('avisos_mensalidade_vip').where('data', '==', dataHoje).get();
  let corrigidos = 0;
  for (const avisoDoc of avisos.docs) {
    const aviso = avisoDoc.data();
    if (aviso.status !== 'enviado' || aviso.formato === 'ciclo_v2' || aviso.correcao_vencimento_enviada) continue;
    const clienteSnap = await db.collection('clientes').where('id', '==', Number(aviso.cliente_id)).limit(1).get();
    if (clienteSnap.empty) continue;
    const c = clienteSnap.docs[0].data();
    if (statusMensalidadeEfetivo(c) !== 'vencida') continue;
    const phone = clienteToWhatsapp(c);
    if (!phone) continue;
    const cicloSnap = await db.collection('ciclos_mensalidade_vip').doc(`${clienteSnap.docs[0].id}_${dataHoje.slice(0, 7)}`).get();
    const numero = Number(cicloSnap.data()?.avisos_enviados || 1);
    await sendText(phone,
      `Correção da mensagem anterior: sua mensalidade venceu no dia *${c.data_vencimento_mensalidade}*. ` +
      `Hoje iniciamos o aviso *${numero} de 2*. Desconsidere a quantidade de dias informada anteriormente.`, true);
    await avisoDoc.ref.set({ correcao_vencimento_enviada: true, correcao_enviada_em: new Date() }, { merge: true });
    corrigidos += 1;
  }
  if (corrigidos) logger.info(`[agend] ${corrigidos} correção(ões) de mensalidade enviada(s)`);
  return corrigidos;
}

async function removerVipInadimplente({ db, doc, cliente, phone, dataHoje, competencia = dataHoje.slice(0, 7) }) {
  if (getTipoCliente(cliente) === 'free') return;
  const chargeRef = db.collection('cobrancas_pix').doc(vipChargeId(doc.id, competencia));
  const chargeSnap = await chargeRef.get();
  if (chargeSnap.exists && chargeSnap.data().provider_order_id) {
    await processOrderWebhook(chargeSnap.data().provider_order_id);
  }
  const [clienteAtual, chargeAtual] = await Promise.all([doc.ref.get(), chargeRef.get()]);
  const atual = clienteAtual.data();
  if (!atual || atual.ativo === false || getTipoCliente(atual) === 'free'
    || clienteToWhatsapp(atual) !== phone || atual.data_vencimento_mensalidade !== cliente.data_vencimento_mensalidade
    || quitada(atual, competencia) || statusMensalidadeEfetivo(atual) === 'paga' || chargeAtual.data()?.status === 'pago') return;

  const groupJid = grupoVipJid();
  if (!groupJid) {
    await sendText(OPERATOR_PHONE, `Não foi possível remover ${cliente.nome} do VIP: configure VIP_GROUP_JID.`, true);
    return;
  }
  await updateGroupParticipants(groupJid, 'remove', [phone]);
  // Removido do grupo por inadimplência → deixa de ser VIP e passa à tabela
  // Free, sem bloqueio por mensalidade. Pagando e sendo reincluído, volta VIP.
  await aplicarConversao(db, doc.ref, cliente, {
    para: 'free', motivo: 'remocao_inadimplencia', origem: 'agendamentos.removerVipInadimplente',
  }, {
    status_vip: 'removido_inadimplencia', removido_grupo_vip_em: new Date(),
    removido_grupo_vip_competencia: competencia, mes_retomada_vip: dataHoje.slice(0, 7),
  });
  await db.collection('ciclos_mensalidade_vip').doc(`${doc.id}_${competencia}`).set({
    status: 'removido', removido_em: new Date(), atualizado_em: new Date(),
  }, { merge: true });
  await db.collection('eventos_mensalidade_vip').add({
    cliente_doc_id: doc.id, cliente_id: cliente.id ?? doc.id, cliente_nome: cliente.nome || '',
    telefone: phone, tipo: 'remocao_inadimplencia', competencia, criado_em: new Date(),
  });
  await sendText(phone, 'Como a mensalidade permaneceu em aberto por 2 dias, sua participação no grupo VIP foi encerrada. Se quiser retornar, responda *PAGAR*.', true);
  await sendText(OPERATOR_PHONE, `🚪 ${cliente.nome} (${phone}) foi removido automaticamente do Grupo VIP após 2 dias sem pagamento.`, true);
}

// ── Reenvio dos avisos de viagem iniciada (Free) que falharam ────────────────
async function jobReenviarAvisosViagemFree() {
  const r = await reenviarFalhasViagemFree({ db: getFirestore(), sendText });
  if (r.enviados || r.falhas) logger.info(`[agend] Avisos de viagem Free reenviados: ${r.enviados} ok, ${r.falhas} falhas`);
}

// ── Backup diário do Firestore para o Storage ───────────────────────────────
async function jobBackupDiario() {
  await rodarBackupDiario();
}

// ── Resumo matinal para o operador — todo dia às 8h ──────────────────────────
async function jobResumoMatinal() {
  logger.info('[agend] Resumo matinal');
  const db = getFirestore();
  const snap = await db.collection('pedidos').get();
  const pedidos = snap.docs.map(d => d.data());
  const conta = (s) => pedidos.filter(p => p.status === s).length;
  const resumo = [
    `*Resumo do dia — ${new Date().toLocaleDateString('pt-BR')}*`,
    '',
    `- Ag. pgto. travessia: ${conta('aguardando_pgto_travessia')}`,
    `- Ag. 50% comissão:    ${conta('aguardando_pgto_comissao_antecipada')}`,
    `- Ag. pgto. comissão:  ${conta('aguardando_pgto_comissao')}`,
    `- Ag. etiqueta:        ${conta('aguardando_etiqueta')}`,
    `- Ag. envio:           ${conta('aguardando_envio')}`,
    `- Em trânsito:         ${conta('em_transito')}`,
    `- Chegou em SP:        ${conta('chegou_sp')}`,
    `- Retirado no PY:     ${conta('retirado_paraguai')}`,
    `✅ Postados:            ${conta('postado')}`,
  ].join('\n');
  await sendText(OPERATOR_PHONE, resumo, true);
}

// ── Alerta pedido parado — todo dia às 9h ────────────────────────────────────
async function jobAlertaPedidoParado() {
  logger.info('[agend] Alerta pedido parado');
  const db = getFirestore();
  const limites = {
    aguardando_pgto_travessia: 5,
    aguardando_pgto_comissao_antecipada: 5,
    aguardando_pgto_comissao:  5,
    aguardando_etiqueta:       3,
    em_transito:               12,
    chegou_sp:                 3,
  };
  const snap = await db.collection('pedidos').get();
  const alertas = [];
  for (const doc of snap.docs) {
    const p = doc.data();
    const limite = limites[p.status];
    if (!limite) continue;
    const hist = (p.historico_status || []).filter(h => h.status === p.status);
    const ultimo = hist[hist.length - 1];
    if (!ultimo?.data) continue;
    const [d, m, y] = (ultimo.data).split('/');
    if (!y) continue;
    const dataStatus = new Date(`${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`);
    const dias = (Date.now() - dataStatus.getTime()) / (1000 * 60 * 60 * 24);
    if (dias >= limite) {
      const cSnap = await db.collection('clientes').where('id', '==', Number(p.cliente_id)).limit(1).get();
      const nome  = cSnap.empty ? `ID ${p.cliente_id}` : cSnap.docs[0].data().nome;
      alertas.push(`• Pedido #${p.id} — ${nome}: ${p.status} há ${Math.round(dias)} dias`);
    }
  }
  if (alertas.length > 0) {
    await sendText(OPERATOR_PHONE, `Pedidos parados — verificar:*\n\n${alertas.join('\n')}`, true);
    logger.info(`[agend] ${alertas.length} pedido(s) parado(s) alertado(s)`);
  }
}

// ── Enviar mensagens enfileiradas — todo dia às 8h ───────────────────────────
async function jobMensagensAgendadas() {
  logger.info('[agend] Enviando mensagens enfileiradas');
  const { sendMedia } = require('./uazapi');
  const mensagens = await getMensagensProcessaveis();
  for (const candidate of mensagens) {
    const m = await claimScheduledMessage(candidate.id);
    if (!m) continue;

    try {
      if (m.tipo === 'text')  await sendText(m.phone, m.mensagem, true);
      if (m.tipo === 'media') await sendMedia(m.phone, m.mediaUrl, m.mimeType, m.caption || '', true);
      await completeScheduledMessage(m.id);
    } catch (err) {
      const failure = await failScheduledMessage(m.id, m.tentativas, err.message);
      logger.error(
        `[agend] Falha mensagem ${m.id} (${failure.attempts}/5):`,
        err.message
      );
      if (failure.permanent) {
        try {
          await sendText(
            OPERATOR_PHONE,
            `Falha permanente ao enviar mensagem da fila ${m.id} para ${m.phone}. Verifique o Railway.`,
            true
          );
        } catch (alertError) {
          logger.error('[agend] Também falhou ao avisar o operador:', alertError.message);
        }
      }
    }
  }
}

function setupAgendamentos() {
  // Falha de qualquer rotina é registrada e avisada ao operador (sem derrubar o agente).
  const r = (fn) => protegerRotina(fn.name || 'rotina', fn)();

  // Toda manhã às 8h — fila + resumo + alerta urgente comissão (segunda)
  cron.schedule('30 3 * * *',  () => r(jobBackupDiario),             { timezone: TZ });
  // A fila também recebe mensagens enviadas pelo painel administrativo.
  // O listener dispara o envio assim que o documento é criado; o cron das 8h
  // permanece apenas como recuperação de mensagens que falharam ou ficaram
  // pendentes enquanto o backend estava reiniciando.
  getFirestore().collection('mensagens_agendadas')
    .where('status', '==', 'pendente')
    .onSnapshot(() => r(jobMensagensAgendadas), error =>
      logger.error('[agend] Listener da fila de mensagens falhou:', error.message));
  cron.schedule('0 8 * * *',   () => r(jobMensagensAgendadas),       { timezone: TZ });
  cron.schedule('0 8 * * *',   () => r(jobResumoMatinal),            { timezone: TZ });
  cron.schedule('0 8 * * 1',   () => r(jobAlertaUrgenteComissao),    { timezone: TZ }); // segunda

  // 9h — lembretes + VIP + pedido parado
  cron.schedule('0 9 * * 1-4', () => r(jobLembreteTravessia),        { timezone: TZ }); // seg-qui
  cron.schedule('0 9 * * *',   () => r(jobLembreteComissao),         { timezone: TZ }); // diário
  cron.schedule('0 9 * * *',   () => r(jobAvisoVip),                 { timezone: TZ });
  cron.schedule('0 9 * * *',   () => r(jobAlertaPedidoParado),       { timezone: TZ });
  cron.schedule('15 9-19 * * *', () => r(jobReenviarAvisosViagemFree), { timezone: TZ });

  // Sexta — alerta urgente de travessia às 9h + corte ao meio-dia
  cron.schedule('0 9  * * 5',  () => r(jobAlertaUrgenteTravessia),   { timezone: TZ });
  cron.schedule('0 12 * * 5',  () => r(jobCorteTravessia),           { timezone: TZ });

  // Segunda — corte de comissão ao meio-dia
  cron.schedule('0 12 * * 1',  () => r(jobCorteComissao),            { timezone: TZ });

  // Também executa ao publicar/reiniciar. A reserva diária no Firestore torna
  // a execução idempotente e permite iniciar hoje os vencidos já existentes.
  const vipStartup = setTimeout(() => r(jobAvisoVip), 5000);
  vipStartup.unref?.();
  const vipCorrection = setTimeout(() => r(jobCorrigirAvisosVipHoje), 10000);
  vipCorrection.unref?.();

  logger.info('[agend] Cron jobs registrados');
}

module.exports = { setupAgendamentos, jobAvisoVip, jobCorrigirAvisosVipHoje, jobMensagensAgendadas, mensagemMensalidadeVip, removerVipInadimplente };
