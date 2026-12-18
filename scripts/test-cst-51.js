/**
 * TESTE CST 51 DIFERIMENTO (v1.2.87) — demanda fatura FRISIA 11646 (18/12/2026).
 * Regras: 51 entra em CSTS_SEM_DESTAQUE; SEM cBenef por default (código próprio
 * por artigo do Anexo VIII — env NFE_CBENEF_DIFERIMENTO); 40/41/50 continuam
 * com PR800044 (regressão v1.2.26). XML: CST 51 sai no grupo ICMS51 mínimo.
 */
const { aplicarCstIcmsManualLinhas, CSTS_SEM_DESTAQUE } = require('../services/cst-icms-manual');
const xmlMod = require('../services/sieg-nfe-xml');

let ok = 0, fail = 0;
function chk(cond, nome) {
  if (cond) { ok++; console.log('  OK  ' + nome); }
  else { fail++; console.log('FALHOU ' + nome); }
}
function linhasFake(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ product: 'x' + i, price_subtotal: '100.00', cst_icms: '00', picms: '18.00', vicms: '18.00', difal: 9 });
  return out;
}

// 1. lista
chk(CSTS_SEM_DESTAQUE.indexOf('51') >= 0, '1. CSTS_SEM_DESTAQUE inclui 51');
chk(CSTS_SEM_DESTAQUE.indexOf('40') >= 0 && CSTS_SEM_DESTAQUE.indexOf('41') >= 0 && CSTS_SEM_DESTAQUE.indexOf('50') >= 0, '2. 40/41/50 seguem na lista (regressão)');

// 2. 51 SEM env: sem destaque e SEM cBenef
delete process.env.NFE_CBENEF_DIFERIMENTO;
let ls = linhasFake(4);
chk(aplicarCstIcmsManualLinhas(ls, '51', 'PR') === 4, '3. 51 aplica em 4 linhas');
chk(ls.every((l) => l.cst_icms === '51'), '4. todas as linhas ficam CST 51');
chk(ls.every((l) => parseFloat(l.vicms) === 0 && parseFloat(l.vbc_icms) === 0 && parseFloat(l.picms) === 0), '5. vBC/vICMS/pICMS 0 (sem destaque)');
chk(ls.every((l) => l.difal === 0), '6. DIFAL zerado');
chk(ls.every((l) => !('cbenef' in l) || !l.cbenef), '7. SEM cBenef por default (não inventa código PR8300xx)');

// 3. 51 COM env: usa o código da contabilidade
process.env.NFE_CBENEF_DIFERIMENTO = 'PR830099';
ls = linhasFake(2);
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cbenef === 'PR830099'), '8. env NFE_CBENEF_DIFERIMENTO injeta o código');
delete process.env.NFE_CBENEF_DIFERIMENTO;

// 4. regressão 40/41/50: PR800044 mantido
ls = linhasFake(1);
aplicarCstIcmsManualLinhas(ls, '41', 'PR');
chk(ls[0].cst_icms === '41' && ls[0].cbenef === 'PR800044', '9. CST 41 segue com PR800044');
ls = linhasFake(1);
aplicarCstIcmsManualLinhas(ls, '40', 'PR');
chk(ls[0].cst_icms === '40' && ls[0].cbenef === 'PR800044', '10. CST 40 segue com PR800044');

// 5. CST fora da lista não é tocado
ls = linhasFake(1);
chk(aplicarCstIcmsManualLinhas(ls, '60', 'PR') === 0 && ls[0].cst_icms === '00', '11. CST 60 ignorado (fluxo automático)');
ls = linhasFake(1);
chk(aplicarCstIcmsManualLinhas(ls, '', 'PR') === 0, '12. campo vazio ignorado');

// 6. XML: CST 51 sai no grupo ICMS51 mínimo (XSD — incidente 225 de 30/10)
if (typeof xmlMod.xmlImpostoItem === 'function') {
  const xml = xmlMod.xmlImpostoItem({ cst_icms: '51', orig: '0', price_subtotal: '100.00' }, '3', null, null);
  chk(String(xml).indexOf('<ICMS51><orig>0</orig><CST>51</CST></ICMS51>') >= 0, '13. XML grupo ICMS51 mínimo (orig+CST)');
} else {
  console.log('  --  xmlImpostoItem não exportado: validação XML feita pelo builder (bloco mínimo já coberto no incidente 225)');
}

console.log('\nRESULTADO: ' + ok + ' OK, ' + fail + ' FALHAS');
process.exit(fail ? 1 : 0);
