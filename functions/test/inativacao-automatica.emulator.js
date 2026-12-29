'use strict';

/**
 * Inativação automática do porteiro local contra o Firestore Emulator.
 *
 * Uso: `npm run test:inativacao-automatica` (sobe/derruba o emulador).
 */

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error('Rode via `npm run test:inativacao-automatica`.');
  process.exit(1);
}

const test = require('node:test');
const assert = require('node:assert/strict');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const {
  inativarAlunosAtrasados,
  iniciarInativacaoAutomatica,
  INATIVADO_POR_NOME,
  MOTIVO,
} = require('../lib/inativacao-automatica');

initializeApp({ projectId: 'demo-gymextreme-test' });
const db = getFirestore();

const AGORA = new Date(2026, 11, 20, 10, 0, 0); // 20/dez/2026
const diasAntes = (n) => new Date(AGORA.getTime() - n * 24 * 60 * 60 * 1000);

async function limpar() {
  for (const col of ['alunos', 'usuarios']) {
    const snap = await db.collection(col).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
}

async function aluno(uid, dados, nome = `Aluno ${uid}`) {
  await db.doc(`alunos/${uid}`).set(dados);
  await db.doc(`usuarios/${uid}`).set({ nome, role: 'aluno' });
}

const venc = (data) => Timestamp.fromDate(data);

test.beforeEach(limpar);

test('inativa só quem tem 30 dias ou mais de atraso', async () => {
  await aluno('em-dia', { ativo: true, proximoVencimento: venc(diasAntes(-5)) });
  await aluno('29-dias', { ativo: true, proximoVencimento: venc(diasAntes(29)) });
  await aluno('30-dias', { ativo: true, proximoVencimento: venc(diasAntes(30)) }, 'Maria Souza');
  await aluno('90-dias', { ativo: true, proximoVencimento: venc(diasAntes(90)) });
  await aluno('sem-vencimento', { ativo: true });

  const { verificados, inativados } = await inativarAlunosAtrasados(db, { agora: AGORA });

  assert.equal(verificados, 5);
  assert.deepEqual(inativados.map((a) => a.uid).sort(), ['30-dias', '90-dias']);
  assert.equal(inativados.find((a) => a.uid === '30-dias').nome, 'Maria Souza');

  for (const uid of ['em-dia', '29-dias', 'sem-vencimento']) {
    assert.equal((await db.doc(`alunos/${uid}`).get()).data().ativo, true, uid);
  }
});

test('grava os mesmos campos da inativação manual, sem apagar o resto', async () => {
  await aluno('x', {
    ativo: true,
    proximoVencimento: venc(diasAntes(31)),
    whatsapp: '5511999999999',
  });

  await inativarAlunosAtrasados(db, { agora: AGORA });

  const dados = (await db.doc('alunos/x').get()).data();
  assert.equal(dados.ativo, false);
  assert.equal(dados.dataInativacao.toDate().getTime(), AGORA.getTime());
  assert.equal(dados.motivoInativacao, MOTIVO);
  assert.equal(dados.inativadoPorUid, 'sistema');
  assert.equal(dados.inativadoPorNome, INATIVADO_POR_NOME);
  // Vencimento e o resto da ficha ficam como estavam.
  assert.equal(dados.proximoVencimento.toDate().getTime(), diasAntes(31).getTime());
  assert.equal(dados.whatsapp, '5511999999999');
});

test('não mexe em quem já está inativo e rodar de novo não muda nada', async () => {
  const inativadoAntes = Timestamp.fromDate(diasAntes(10));
  await aluno('ja-inativo', {
    ativo: false,
    proximoVencimento: venc(diasAntes(60)),
    dataInativacao: inativadoAntes,
    motivoInativacao: 'Mudou de cidade',
  });
  await aluno('novo', { ativo: true, proximoVencimento: venc(diasAntes(40)) });

  const primeira = await inativarAlunosAtrasados(db, { agora: AGORA });
  const segunda = await inativarAlunosAtrasados(db, { agora: new Date(AGORA.getTime() + 60_000) });

  assert.deepEqual(primeira.inativados.map((a) => a.uid), ['novo']);
  assert.equal(segunda.verificados, 0);
  assert.equal(segunda.inativados.length, 0);

  const jaInativo = (await db.doc('alunos/ja-inativo').get()).data();
  assert.equal(jaInativo.motivoInativacao, 'Mudou de cidade');
  assert.equal(jaInativo.dataInativacao.toMillis(), inativadoAntes.toMillis());
  // A data da inativação do "novo" é a da primeira rodada.
  const novo = (await db.doc('alunos/novo').get()).data();
  assert.equal(novo.dataInativacao.toDate().getTime(), AGORA.getTime());
});

test('quem pagou entre a consulta e a gravação não é inativado', async () => {
  await aluno('pagou', { ativo: true, proximoVencimento: venc(diasAntes(35)) });

  // Simula a recepção recebendo a mensalidade logo depois da consulta:
  // a transação relê o aluno e vê o vencimento novo.
  const original = db.runTransaction.bind(db);
  db.runTransaction = async (fn) => {
    await db.doc('alunos/pagou').set({ proximoVencimento: venc(diasAntes(-30)) }, { merge: true });
    db.runTransaction = original;
    return original(fn);
  };

  const { inativados } = await inativarAlunosAtrasados(db, { agora: AGORA });

  assert.equal(inativados.length, 0);
  assert.equal((await db.doc('alunos/pagou').get()).data().ativo, true);
});

test('iniciarInativacaoAutomatica roda ao ligar e registra no log', async () => {
  await aluno('atrasado', { ativo: true, proximoVencimento: venc(diasAntes(400)) }, 'João Lima');

  const linhas = [];
  const parar = iniciarInativacaoAutomatica(db, { log: (l) => linhas.push(l), intervaloMs: 60_000 });
  try {
    for (let i = 0; i < 50 && linhas.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
  } finally {
    parar();
  }

  assert.equal(linhas.length, 1);
  assert.match(linhas[0], /1 aluno\(s\) inativado\(s\).*João Lima/);
  assert.equal((await db.doc('alunos/atrasado').get()).data().ativo, false);
});
