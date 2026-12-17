/**
 * Regressão v1.2.79 — montarInstallmentsComDatas (6 casos do worklog 4d31aae)
 * + montarInstallments padrão. Complementa test-limite-fresco.js (v1.2.80).
 */
process.env.CREDIX_API_KEY = process.env.CREDIX_API_KEY || 'chave-teste-local';
const credix = require('../services/credix');

let ok = 0, falhas = 0;
function check(nome, cond) {
  if (cond) { ok++; console.log('  OK  ' + nome); }
  else { falhas++; console.log('  FALHOU  ' + nome); }
}

(async () => {
  const TOTAL = 4080430; // R$ 40.804,30 (exemplo 30/60/90)

  console.log('1) sem config -> termDays da forma');
  let r = credix.montarInstallmentsComDatas('Credix 30/60/90', TOTAL, null);
  check('3 parcelas termDays 30/60/90', r.installments.length === 3
    && r.installments[0].termDays === 30 && r.installments[2].termDays === 90
    && !r.installments[0].maturityDate && r.installments[0].faceValueCents > 0);

  console.log('2) datas + valores (soma = total ±0.02)');
  r = credix.montarInstallmentsComDatas('Credix 30/60/90', TOTAL, [
    { numero: 1, data: '2027-01-20', valor: 13601.43 },
    { numero: 2, data: '2027-02-20', valor: 13601.43 },
    { numero: 3, data: '2027-03-20', valor: 13601.44 },
  ]);
  check('maturityDate por parcela', r.installments.every(i => !!i.maturityDate && i.termDays === undefined));
  const soma = r.installments.reduce((s, i) => s + i.faceValueCents, 0);
  check('soma = total', Math.abs(soma - TOTAL) <= 2);
  check('datas preservadas', r.installments[0].maturityDate.indexOf('2027-01-20') !== -1);

  console.log('3) datas só (valores pela distribuição da forma)');
  r = credix.montarInstallmentsComDatas('Credix 30/60/90', TOTAL, [
    { numero: 1, data: '2027-01-20', valor: 0 },
    { numero: 2, data: '2027-02-20', valor: 0 },
    { numero: 3, data: '2027-03-20', valor: 0 },
  ]);
  check('3 maturityDate', r.installments.filter(i => i.maturityDate).length === 3);
  const soma3 = r.installments.reduce((s, i) => s + i.faceValueCents, 0);
  check('soma = total', soma3 === TOTAL);

  console.log('4) contagem divergente (2 datas p/ forma 3 parcelas) -> fallback termDays');
  r = credix.montarInstallmentsComDatas('Credix 30/60/90', TOTAL, [
    { numero: 1, data: '2027-01-20', valor: 0 },
    { numero: 2, data: '2027-02-20', valor: 0 },
  ]);
  check('volta termDays (silencioso, motivo null)', !!r.installments[0].termDays && !r.installments[0].maturityDate && r.motivo === null);

  console.log('5) data no passado -> fallback termDays (boleto nunca nasce vencido)');
  const HOJE = new Date(); HOJE.setDate(HOJE.getDate() - 1);
  const ontem = HOJE.toISOString().slice(0, 10);
  r = credix.montarInstallmentsComDatas('Credix 30D', TOTAL, [{ numero: 1, data: ontem, valor: 0 }]);
  check('fallback termDays', !!r.installments[0].termDays && !r.installments[0].maturityDate);

  console.log('6) 30D com 1 data');
  r = credix.montarInstallmentsComDatas('Credix 30D', TOTAL, [{ numero: 1, data: '2027-01-20', valor: TOTAL / 100 }]);
  check('1 maturityDate + 1 valor', r.installments.length === 1
    && r.installments[0].maturityDate.indexOf('2027-01-20') !== -1
    && r.installments[0].faceValueCents === TOTAL);

  console.log('\n=== RESULTADO: ' + ok + ' OK, ' + falhas + ' FALHAS ===');
  process.exit(falhas ? 1 : 0);
})().catch(e => { console.error('ERRO FATAL:', e); process.exit(1); });
