/**
 * TESTE CST 51 DIFERIMENTO PARCIAL (v1.2.88) — demanda fatura FRISIA 11646/75676.
 * Regras (art. 28 Anexo VIII RICMS-PR, desde 13/03/2023):
 *   - CST 51 sai COM destaque: BC = valor do item, alíquota efetiva 12%
 *     (mantém a do fluxo automático p/ parceiro com IE; env NFE_CST51_PARCIAL_ALIQ),
 *     vICMS = BC × alíq. por linha (consistência 798/799) + cBenef PR830001
 *     (env NFE_CBENEF_DIFERIMENTO sobrepõe) — sem código = rejeição 930;
 *     código de outra família = rejeição 928.
 *   - env NFE_CST51_MODO='total' = comportamento v1.2.87 (sem destaque, sem cBenef).
 *   - 40/41/50: sem destaque + PR800044 (regressão v1.2.26).
 *   - XML: ICMS51 completo quando pICMS>0; mínimo quando total.
 */
const { aplicarCstIcmsManualLinhas, CSTS_SEM_DESTAQUE, CSTS_MANUAIS } = require('../services/cst-icms-manual');
const { xmlImpostoItem } = require('../services/sieg-nfe-xml');

let ok = 0, fail = 0;
function chk(cond, nome) {
  if (cond) { ok++; console.log('  OK  ' + nome); }
  else { fail++; console.log('FALHOU ' + nome); }
}
// Linhas como o fluxo automático deixa (FRISIA 11646: CST 00, 12%, BC = subtotal)
function linhasFrisia() {
  return [
    { cProd: '634', price_subtotal: '4165.20', cst_icms: '00', picms: '12.00', vbc_icms: '4165.20', vicms: '499.82', difal: 0 },
    { cProd: '884', price_subtotal: '2015.00', cst_icms: '00', picms: '12.00', vbc_icms: '2015.00', vicms: '241.80', difal: 0 },
    { cProd: '639', price_subtotal: '881.40', cst_icms: '00', picms: '12.00', vbc_icms: '881.40', vicms: '105.77', difal: 0 },
    { cProd: '834', price_subtotal: '10679.40', cst_icms: '00', picms: '12.00', vbc_icms: '10679.40', vicms: '1281.53', difal: 0 },
  ];
}
function limpaEnv() { delete process.env.NFE_CST51_MODO; delete process.env.NFE_CBENEF_DIFERIMENTO; delete process.env.NFE_CST51_PARCIAL_ALIQ; }

// 1. listas
chk(CSTS_MANUAIS.indexOf('51') >= 0, '1. CSTS_MANUAIS inclui 51');
chk(CSTS_SEM_DESTAQUE.indexOf('51') < 0 && CSTS_SEM_DESTAQUE.join(',') === '40,41,50', '2. CSTS_SEM_DESTAQUE = 40/41/50 (51 saiu — parcial tem destaque)');

// 2. PARCIAL padrão — valores da FRISIA
limpaEnv();
let ls = linhasFrisia();
chk(aplicarCstIcmsManualLinhas(ls, '51', 'PR') === 4, '3. 51 aplica em 4 linhas');
chk(ls.every((l) => l.cst_icms === '51'), '4. todas as linhas CST 51');
chk(ls.every((l) => l.cbenef === 'PR830001'), '5. cBenef PR830001 em todas (evita 930)');
chk(ls[0].vbc_icms === '4165.20' && ls[0].picms === '12.00' && ls[0].vicms === '499.82', '6. linha 1: BC 4165.20, alíq 12.00, vICMS 499.82');
chk(ls[2].vicms === '105.77' && ls[3].vicms === '1281.53', '7. linhas 3/4 com arredondamento por item (798/799)');
const soma = ls.reduce((s, l) => s + parseFloat(l.vicms), 0);
chk(Math.round(soma * 100) / 100 === 2128.92, '8. ICMSTot.vICMS esperado = 2128.92 (12% de 17741.00)');
chk(ls.every((l) => l.mod_bc === '3' && l.csosn === '' && l.difal === 0), '9. modBC 3, sem CSOSN, sem DIFAL');

// 3. PARCIAL com linha sem alíquota -> default 12; env sobrepõe
limpaEnv();
ls = [{ price_subtotal: '100.00', cst_icms: '00', vbc_icms: '100.00' }];
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls[0].picms === '12.00' && ls[0].vicms === '12.00', '10. sem picms no fluxo: default 12%');
limpaEnv();
process.env.NFE_CST51_PARCIAL_ALIQ = '15';
ls = [{ price_subtotal: '100.00', cst_icms: '00', vbc_icms: '100.00' }];
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls[0].picms === '15.00' && ls[0].vicms === '15.00', '11. env NFE_CST51_PARCIAL_ALIQ sobrepõe a alíquota');
limpaEnv();
process.env.NFE_CBENEF_DIFERIMENTO = 'PR830002';
ls = linhasFrisia();
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cbenef === 'PR830002'), '12. env NFE_CBENEF_DIFERIMENTO sobrepõe o código');

// 4. MODO TOTAL (v1.2.87 preservado)
limpaEnv();
process.env.NFE_CST51_MODO = 'total';
ls = linhasFrisia();
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cst_icms === '51' && parseFloat(l.vicms) === 0 && parseFloat(l.vbc_icms) === 0), '13. modo total: sem destaque');
chk(ls.every((l) => !l.cbenef), '14. modo total: SEM cBenef por default');
process.env.NFE_CBENEF_DIFERIMENTO = 'PR830005';
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cbenef === 'PR830005'), '15. modo total: cBenef entra só via env');
limpaEnv();

// 5. regressão 40/41/50
limpaEnv();
ls = [{ price_subtotal: '100.00', cst_icms: '00', picms: '12.00', vbc_icms: '100.00', vicms: '12.00' }];
aplicarCstIcmsManualLinhas(ls, '41', 'PR');
chk(ls[0].cst_icms === '41' && ls[0].cbenef === 'PR800044' && parseFloat(ls[0].vicms) === 0, '16. CST 41: sem destaque + PR800044 (regressão)');
ls = [{ price_subtotal: '100.00', cst_icms: '00', picms: '12.00', vbc_icms: '100.00', vicms: '12.00' }];
aplicarCstIcmsManualLinhas(ls, '40', 'PR');
chk(ls[0].cst_icms === '40' && ls[0].cbenef === 'PR800044', '17. CST 40: sem destaque + PR800044 (regressão)');

// 6. CST fora da lista / vazio
ls = [{ cst_icms: '00' }];
chk(aplicarCstIcmsManualLinhas(ls, '60', 'PR') === 0 && ls[0].cst_icms === '00', '18. CST 60 ignorado');
ls = [{ cst_icms: '00' }];
chk(aplicarCstIcmsManualLinhas(ls, '', 'PR') === 0, '19. campo vazio ignorado');

// 7. XML: ICMS51 completo no parcial / mínimo no total
const xmlParcial = xmlImpostoItem({ cst_icms: '51', orig: '0', mod_bc: '3', vbc_icms: '4165.20', picms: '12.00', vicms: '499.82', price_subtotal: '4165.20' }, '1', null, null);
chk(String(xmlParcial).indexOf('<ICMS51><orig>0</orig><CST>51</CST><modBC>3</modBC><vBC>4165.20</vBC><pICMS>12.00</pICMS><vICMS>499.82</vICMS></ICMS51>') >= 0, '20. XML parcial: ICMS51 completo (modBC/vBC/pICMS/vICMS na ordem do XSD)');
const xmlTotal = xmlImpostoItem({ cst_icms: '51', orig: '0', picms: '0.00', vicms: '0.00', price_subtotal: '4165.20' }, '1', null, null);
chk(String(xmlTotal).indexOf('<ICMS51><orig>0</orig><CST>51</CST></ICMS51>') >= 0, '21. XML total: ICMS51 mínimo (orig+CST)');

console.log('\nRESULTADO: ' + ok + ' OK, ' + fail + ' FALHAS');
process.exit(fail ? 1 : 0);
