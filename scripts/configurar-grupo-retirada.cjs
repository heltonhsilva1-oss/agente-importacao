'use strict';

const fs = require('node:fs');
const admin = require('firebase-admin');

async function main() {
  const [credentialPath, jid, nome] = process.argv.slice(2);
  if (!credentialPath || !/^\d+(?:-\d+)?@g\.us$/.test(jid || '') || !nome) {
    throw new Error('Uso: node configurar-grupo-retirada.cjs <credencial> <jid> <nome>');
  }
  const credential = JSON.parse(fs.readFileSync(credentialPath, 'utf8'));
  admin.initializeApp({ credential: admin.credential.cert(credential) });
  const ref = admin.firestore().collection('configuracoes').doc('global');
  await ref.set({ grupoRetiradaJid: jid, grupoRetiradaNome: nome }, { merge: true });
  const saved = (await ref.get()).data();
  if (saved.grupoRetiradaJid !== jid || saved.grupoRetiradaNome !== nome) {
    throw new Error('A configuração salva não corresponde ao grupo solicitado.');
  }
  console.log(JSON.stringify({ grupo: saved.grupoRetiradaNome, jid: saved.grupoRetiradaJid }));
  await admin.app().delete();
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
