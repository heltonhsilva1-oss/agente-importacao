'use strict';

function quitada(c, competencia) {
  const ultima = c.mensalidade_competencia_paga || String(c.data_pagamento_mensalidade || '').slice(0, 7);
  return ultima >= competencia || (Array.isArray(c.historico_pagamentos_mensalidade)
    && c.historico_pagamentos_mensalidade.some(p =>
      (p?.competencia || String(p?.data || p).slice(0, 7)) === competencia));
}

// Só retoma um atraso documentado. O vencimento no último dia ainda
// não teve oportunidade de abrir o ciclo de atraso antes da virada.
async function competenciaAnterior(db, id, c, hoje) {
  const [ano, mes] = hoje.split('-').map(Number);
  const fim = new Date(Date.UTC(ano, mes - 1, 0)).toISOString().slice(0, 10);
  const ref = fim.slice(0, 7);
  if (quitada(c, ref) || c.data_entrada_grupo > fim) return null;
  const ciclo = (await db.collection('ciclos_mensalidade_vip').doc(id + '_' + ref).get()).data();
  if (ciclo) return ciclo.status === 'cobrando' && ciclo.avisos_enviados > 0 ? ref : null;
  if (Number(c.data_vencimento_mensalidade) < Number(fim.slice(-2))) return null;
  const aviso = (await db.collection('avisos_mensalidade_vip').doc(id + '_' + fim).get()).data();
  return aviso?.tipo === 'preventivo' && aviso.status === 'enviado' ? ref : null;
}

function chaveCadastro(c) {
  const cpf = String(c.cpf || '').replace(/\D/g, '');
  const tel = String(c.telefone || '').replace(/\D/g, '').slice(-11);
  return cpf.length === 11 && tel.length >= 10 ? cpf + ':' + tel : null;
}

function cadastrosPrincipais(docs) {
  const principais = new Map();
  for (const doc of docs) {
    const c = doc.data();
    const chave = chaveCadastro(c);
    if (!chave || c.ativo === false || c.tipo_cliente === 'free') continue;
    const atual = principais.get(chave);
    if (!atual || String(c.data_pagamento_mensalidade || '') > String(atual.data().data_pagamento_mensalidade || '')) {
      principais.set(chave, doc);
    }
  }
  return docs.filter(doc => {
    const principal = principais.get(chaveCadastro(doc.data()));
    return !principal || principal.id === doc.id;
  });
}

module.exports = { competenciaAnterior, quitada, cadastrosPrincipais };
