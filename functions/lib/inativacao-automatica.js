'use strict';

/**
 * Inativação automática: o aluno com 30 dias de mensalidade atrasada vira
 * inativo sozinho. Roda no porteiro local (computador da academia), sem
 * Cloud Function: o projeto fica no plano gratuito do Firebase.
 *
 * A decisão é a mesma da Cloud Function (`avaliarCicloInadimplencia`, em
 * inadimplencia.js). Aqui só a parte da inativação: as mensagens de
 * WhatsApp dos 15 e 45 dias dependem da API paga do WhatsApp e ficam de
 * fora.
 *
 * Grava os mesmos campos da inativação manual pela ficha do aluno
 * (`AlunoService.inativarAluno`), então o app mostra "Inativo" com o
 * motivo e quem inativou. Reativar continua sendo receber a mensalidade.
 */

const { Timestamp } = require('firebase-admin/firestore');
const { avaliarCicloInadimplencia, DIAS_INATIVACAO } = require('./inadimplencia');

const INATIVADO_POR_UID = 'sistema';
const INATIVADO_POR_NOME = 'Sistema (automático)';
const MOTIVO = `Automático: ${DIAS_INATIVACAO} dias sem pagar a mensalidade`;

/** A cada quantas horas o porteiro confere (também confere ao abrir). */
const INTERVALO_HORAS = 6;

function deveInativar(dados, agora) {
  if (dados.ativo !== true) return false;
  const proximoVencimento = dados.proximoVencimento ? dados.proximoVencimento.toDate() : null;
  const acao = avaliarCicloInadimplencia(
    { ativo: true, proximoVencimento, dataInativacao: null },
    agora,
  );
  return acao.tipo === 'inativar';
}

/**
 * Confere todos os alunos ativos e inativa quem passou de 30 dias de
 * atraso. Cada aluno é relido numa transação antes de gravar: se a
 * recepção recebeu a mensalidade nesse meio tempo, ele não é inativado.
 *
 * @param {FirebaseFirestore.Firestore} db
 * @param {{ agora?: Date }} [opcoes]
 * @returns {Promise<{ verificados: number, inativados: {uid: string, nome: string|null}[] }>}
 */
async function inativarAlunosAtrasados(db, { agora = new Date() } = {}) {
  const ativos = await db.collection('alunos').where('ativo', '==', true).get();
  const inativados = [];

  for (const doc of ativos.docs) {
    if (!deveInativar(doc.data(), agora)) continue;

    const inativou = await db.runTransaction(async (tx) => {
      const atual = await tx.get(doc.ref);
      if (!atual.exists || !deveInativar(atual.data(), agora)) return false;
      tx.set(
        doc.ref,
        {
          ativo: false,
          dataInativacao: Timestamp.fromDate(agora),
          motivoInativacao: MOTIVO,
          inativadoPorUid: INATIVADO_POR_UID,
          inativadoPorNome: INATIVADO_POR_NOME,
        },
        { merge: true },
      );
      return true;
    });

    if (inativou) {
      const usuario = await db.collection('usuarios').doc(doc.id).get();
      inativados.push({ uid: doc.id, nome: (usuario.data() || {}).nome || null });
    }
  }

  return { verificados: ativos.size, inativados };
}

/**
 * Liga a conferência no porteiro: uma vez agora e depois a cada
 * INTERVALO_HORAS. Erros (ex.: sem internet) só vão pro log; a próxima
 * rodada tenta de novo. Devolve a função que desliga.
 *
 * @param {FirebaseFirestore.Firestore} db
 * @param {{ log?: (linha: string) => void, intervaloMs?: number }} [opcoes]
 */
function iniciarInativacaoAutomatica(
  db,
  { log = console.log, intervaloMs = INTERVALO_HORAS * 60 * 60 * 1000 } = {},
) {
  const hora = () => new Date().toLocaleTimeString('pt-BR');

  const rodar = async () => {
    try {
      const { verificados, inativados } = await inativarAlunosAtrasados(db);
      if (inativados.length === 0) {
        log(`[${hora()}] Inativação automática: ${verificados} aluno(s) ativo(s) conferido(s), ninguém com ${DIAS_INATIVACAO} dias de atraso.`);
      } else {
        const nomes = inativados.map((a) => a.nome || a.uid).join(', ');
        log(`[${hora()}] Inativação automática: ${inativados.length} aluno(s) inativado(s) por ${DIAS_INATIVACAO} dias de atraso: ${nomes}`);
      }
    } catch (erro) {
      log(`[${hora()}] Inativação automática falhou (tenta de novo depois): ${erro && erro.message ? erro.message : erro}`);
    }
  };

  rodar();
  const timer = setInterval(rodar, intervaloMs);
  return () => clearInterval(timer);
}

module.exports = {
  inativarAlunosAtrasados,
  iniciarInativacaoAutomatica,
  INATIVADO_POR_NOME,
  MOTIVO,
  INTERVALO_HORAS,
};
