/**
 * TESTE CST 51 DIFERIMENTO PARCIAL (v1.2.89) — demanda fatura FRISIA 11646/75676.
 * Codificação canônica (art. 28 Anexo VIII RICMS-PR + NT 2020.005):
 *   - pICMS NOMINAL 19% (env NFE_CST51_NOMINAL), vICMSOp = BC×pICMS (780),
 *     pDif 36.84 (env NFE_CST51_PDIF), vICMSDif = Op×pDif (781),
 *     vICMS = Op − Dif (353) => carga efetiva ≈ 12% destacada;
 *   - cBenefRBC PR830001 DENTRO do grupo ICMS51 (prod/cBenef não chega ao ICMS51
 *     — NF 75676: 930 com ele presente; 929 sem o trio);
 *   - env NFE_CST51_MODO='total' = v1.2.87 (sem destaque, cBenef só via env);
 *   - 40/41/50: sem destaque + PR800044 via prod/cBenef (regressão v1.2.26);
 *   - XML: ICMS51 na ordem do XSD VIGENTE (leiauteNFe_v4.00 do SVRS —
 *     autorizadora da SEFAZ-PR; v1.2.95, validado com lxml em 18/12; os 225 de
 *     18/12 são consistentes com este leiaute): orig, CST, modBC, cBenefRBC,
 *     vBC, pICMS, vICMSOp, pDif, vICMSDif, vICMS, vBCFCP, pFCP, vFCP, pFCPDif,
 *     vFCPDif — sem vICMSDeferred (não existe no leiaute).
 */
const { aplicarCstIcmsManualLinhas, CSTS_SEM_DESTAQUE, CSTS_MANUAIS } = require('../services/cst-icms-manual');
const { xmlImpostoItem } = require('../services/sieg-nfe-xml');

let ok = 0, fail = 0;
function chk(cond, nome) {
  if (cond) { ok++; console.log('  OK  ' + nome); }
  else { fail++; console.log('FALHOU ' + nome); }
}
function linhasFrisia() {
  return [
    { cProd: '634', price_subtotal: '4165.20', cst_icms: '00', picms: '12.00', vbc_icms: '4165.20', vicms: '499.82', difal: 0 },
    { cProd: '884', price_subtotal: '2015.00', cst_icms: '00', picms: '12.00', vbc_icms: '2015.00', vicms: '241.80', difal: 0 },
    { cProd: '639', price_subtotal: '881.40', cst_icms: '00', picms: '12.00', vbc_icms: '881.40', vicms: '105.77', difal: 0 },
    { cProd: '834', price_subtotal: '10679.40', cst_icms: '00', picms: '12.00', vbc_icms: '10679.40', vicms: '1281.53', difal: 0 },
  ];
}
function limpaEnv() { delete process.env.NFE_CST51_MODO; delete process.env.NFE_CBENEF_DIFERIMENTO; delete process.env.NFE_CST51_NOMINAL; delete process.env.NFE_CST51_PDIF; }

// 1. listas
chk(CSTS_MANUAIS.indexOf('51') >= 0, '1. CSTS_MANUAIS inclui 51');
chk(CSTS_SEM_DESTAQUE.indexOf('51') < 0 && CSTS_SEM_DESTAQUE.join(',') === '40,41,50', '2. CSTS_SEM_DESTAQUE = 40/41/50');

// 2. PARCIAL padrão — codificação canônica do art. 28 (valores da FRISIA)
limpaEnv();
let ls = linhasFrisia();
chk(aplicarCstIcmsManualLinhas(ls, '51', 'PR') === 4, '3. 51 aplica em 4 linhas');
chk(ls.every((l) => l.cst_icms === '51' && l.mod_bc === '3' && l.difal === 0 && l.csosn === ''), '4. CST 51, modBC 3, sem CSOSN/DIFAL');
chk(ls.every((l) => l.picms === '19.00'), '5. pICMS nominal 19.00 em todas');
chk(ls.every((l) => l.cbenef_rbc === 'PR830001'), '6. cBenefRBC PR830001 em todas (dentro do grupo ICMS51)');
chk(ls.every((l) => l.cbenef === 'PR830001'), '7. prod/cBenef TAMBÉM é enviado p/ 51 (regra 930 SEFAZ-PR verifica prod/cBenef — 930 2x em 22h38 com só cBenefRBC)');
chk(ls[0].vicmsop === '791.39' && ls[0].vicmsdif === '291.55' && ls[0].vicms === '499.84', '8. linha 1: Op 791.39, Dif 291.55, vICMS 499.84 (780/781/353)');
chk(ls[0].predbc === '0.00' && ls[0].vicmsdeferred === undefined && !('vbcfcp' in ls[0]), '8b. pRedBC=0.00 presente (conjunto completo da 929) + SEM vICMSDeferred + SEM campos de FCP forçados (regra 874 rejeitou FCP zerado em 23h08)');
chk(ls[1].vicms === '241.81' && ls[2].vicms === '105.77' && ls[3].vicms === '1281.57', '9. linhas 2-4: Op−Dif por item');
const soma = ls.reduce((s, l) => s + parseFloat(l.vicms), 0);
chk(Math.round(soma * 100) / 100 === 2128.99, '10. ICMSTot.vICMS = 2128.99 (carga efetiva 12.0000% — art. 28 alínea a)');
const somaOp = ls.reduce((s, l) => s + parseFloat(l.vicmsop), 0);
chk(Math.round(somaOp * 100) / 100 === 3370.80, '11. ICMSTot coerente: soma vICMSOp = 3370.80 (19% de 17741)');

// 3. overrides por env
limpaEnv();
process.env.NFE_CST51_NOMINAL = '18';
ls = [{ price_subtotal: '100.00', cst_icms: '00', vbc_icms: '100.00' }];
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls[0].picms === '18.00' && ls[0].vicmsop === '18.00' && ls[0].vicmsdif === '6.63' && ls[0].vicms === '11.37', '12. env NFE_CST51_NOMINAL muda nominal e o trio');
limpaEnv();
process.env.NFE_CST51_PDIF = '100';
ls = [{ price_subtotal: '100.00', cst_icms: '00', vbc_icms: '100.00' }];
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls[0].vicmsdif === '19.00' && ls[0].vicms === '0.00', '13. env NFE_CST51_PDIF=100 => diferimento total');
limpaEnv();
process.env.NFE_CBENEF_DIFERIMENTO = 'PR830002';
ls = linhasFrisia();
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cbenef_rbc === 'PR830002'), '14. env NFE_CBENEF_DIFERIMENTO sobrepõe o código');

// 4. MODO TOTAL (v1.2.87 preservado)
limpaEnv();
process.env.NFE_CST51_MODO = 'total';
ls = linhasFrisia();
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cst_icms === '51' && parseFloat(l.vicms) === 0 && parseFloat(l.vbc_icms) === 0), '15. modo total: sem destaque');
chk(ls.every((l) => !l.cbenef_rbc && !l.cbenef), '16. modo total: SEM cBenef por default');
process.env.NFE_CBENEF_DIFERIMENTO = 'PR830005';
aplicarCstIcmsManualLinhas(ls, '51', 'PR');
chk(ls.every((l) => l.cbenef_rbc === 'PR830005' && l.cbenef === 'PR830005'), '17. modo total: cBenef entra só via env (cbenef_rbc + prod/cBenef)');
limpaEnv();

// 5. regressão 40/41/50
limpaEnv();
ls = [{ price_subtotal: '100.00', cst_icms: '00', picms: '12.00', vbc_icms: '100.00', vicms: '12.00' }];
aplicarCstIcmsManualLinhas(ls, '41', 'PR');
chk(ls[0].cst_icms === '41' && ls[0].cbenef === 'PR800044' && parseFloat(ls[0].vicms) === 0, '18. CST 41: sem destaque + PR800044 (prod/cBenef, regressão)');
ls = [{ price_subtotal: '100.00', cst_icms: '00', picms: '12.00', vbc_icms: '100.00', vicms: '12.00' }];
aplicarCstIcmsManualLinhas(ls, '40', 'PR');
chk(ls[0].cst_icms === '40' && ls[0].cbenef === 'PR800044', '19. CST 40: sem destaque + PR800044 (regressão)');

// 6. CST fora da lista / vazio
ls = [{ cst_icms: '00' }];
chk(aplicarCstIcmsManualLinhas(ls, '60', 'PR') === 0 && ls[0].cst_icms === '00', '20. CST 60 ignorado');
ls = [{ cst_icms: '00' }];
chk(aplicarCstIcmsManualLinhas(ls, '', 'PR') === 0, '21. campo vazio ignorado');

// 7. XML: ordem do grupo ICMS51 no XSD VIGENTE (SVRS — v1.2.95, validado lxml)
const xmlParcial = xmlImpostoItem({ cst_icms: '51', orig: '0', mod_bc: '3', vbc_icms: '4165.20', predbc: '0.00', picms: '19.00', vicms: '499.84', vicmsop: '791.39', pdif: '36.84', vicmsdif: '291.55', vbcfcp: '0.00', pfcp: '0.00', vfcp: '0.00', pfcpdif: '0.00', vfcpdif: '0.00', cbenef_rbc: 'PR830001', price_subtotal: '4165.20' }, '1', null, null);
chk(String(xmlParcial).indexOf('<ICMS51><orig>0</orig><CST>51</CST><modBC>3</modBC><pRedBC>0.00</pRedBC><cBenefRBC>PR830001</cBenefRBC><vBC>4165.20</vBC><pICMS>19.00</pICMS><vICMSOp>791.39</vICMSOp><pDif>36.84</pDif><vICMSDif>291.55</vICMSDif><vICMS>499.84</vICMS></ICMS51>') >= 0, '22. XML parcial: pRedBC após modBC, trio ENTRE pICMS e vICMS, cBenefRBC antes de vBC, SEM FCP zerado (874 de 23h08)');
chk(String(xmlParcial).indexOf('vICMSDeferred') < 0 && String(xmlParcial).indexOf('vBCFCP') < 0, '22b. SEM vICMSDeferred e SEM campos de FCP (874 de 23h08; opcional no leiaute)');
const xmlComFcp = xmlImpostoItem({ cst_icms: '51', orig: '0', mod_bc: '3', vbc_icms: '100.00', predbc: '0.00', picms: '19.00', vicms: '8.10', vicmsop: '19.00', pdif: '36.84', vicmsdif: '7.00', vbcfcp: '100.00', pfcp: '2.00', vfcp: '2.00', pfcpdif: '36.84', vfcpdif: '0.74', cbenef_rbc: 'PR830001', price_subtotal: '100.00' }, '1', null, null);
chk(String(xmlComFcp).indexOf('<vBCFCP>100.00</vBCFCP><pFCP>2.00</pFCP><vFCP>2.00</vFCP><pFCPDif>36.84</pFCPDif><vFCPDif>0.74</vFCPDif>') >= 0, '22c. FCP real: campos emitidos normalmente');
const xmlTotal = xmlImpostoItem({ cst_icms: '51', orig: '0', picms: '0.00', vicms: '0.00', cbenef_rbc: 'PR830005', price_subtotal: '4165.20' }, '1', null, null);
chk(String(xmlTotal).indexOf('<ICMS51><orig>0</orig><CST>51</CST><cBenefRBC>PR830005</cBenefRBC></ICMS51>') >= 0, '23. XML total: bloco mínimo + cBenefRBC (env)');
const xmlTotalSimples = xmlImpostoItem({ cst_icms: '51', orig: '0', picms: '0.00', vicms: '0.00', price_subtotal: '4165.20' }, '1', null, null);
chk(String(xmlTotalSimples).indexOf('<ICMS51><orig>0</orig><CST>51</CST></ICMS51>') >= 0, '24. XML total sem código: bloco mínimo orig+CST');

console.log('\nRESULTADO: ' + ok + ' OK, ' + fail + ' FALHAS');
process.exit(fail ? 1 : 0);
