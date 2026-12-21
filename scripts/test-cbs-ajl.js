/**
 * test-cbs-ajl.js — Teste do modo 'ajl2027' (premissa AJL da Reforma Tributária/CBS).
 *
 * PREMISSA DO TESTE (Marcus/AJL, dez/2026) — fatura INBRAELL de R$ 1.000:
 *   vProd 1000,00 | ICMS 12% = 120,00 (embutido) | base CBS = vProd − vICMS = 880,00
 *   pCBS 10,50% (alíquota de referência da CBS em 2027 — Resolução Senado nº 61/2026,
 *   aprovada em 09/12/2026) | vCBS = 880 × 10,50% = 92,40
 *   IBS 2027 (art. 344 LC 214/25): UF 0,05% = 0,44 + Mun 0,05% = 0,44 → vIBS 0,88
 *   vNF (v1.2.105, Marcus: "o valor total da NF-e é pra ser 1.093,28 — você entende
 *   que ao inserir os produtos o CBS será calculado já no valor final da NF?"):
 *   vNF = vProd + vCBS + vIBS = 1.000 + 92,40 + 0,88 = 1.093,28 (CBS/IBS por fora
 *   COMO O IPI, somando no total da NF — calculados do próprio item na emissão)
 *   | vNFTot = vNF + vIS 0,00 = 1.093,28 | escape NFE_VNF_REFORMA=off → vNF
 *   1.000,00 (modelo 2026 — o valor que a autorizadora somou na rejeição 610 REAL
 *   da NF 75684 às 14:01: "vNF informado 1092.40, vNF calculado 1000.00")
 *
 * LASTRO NA NT 2025.002-RTC v1.61 (09/12/2026):
 *   - UB56-10 Exceção 6: "Em Homologação, em 2026, aceitar também a alíquota da CBS
 *     de 2027 (para testes)" — pCBS 10,50% é aceito em tpAmb=2;
 *   - UB18-10 Exceção 3 / UB37-10 Exceção 3: homologação aceita IBS UF/Mun de 2027
 *     (0,05%) em 2026;
 *   - UB56-10 (base): em PRODUÇÃO em 2025/2026 pCBS deve ser 0,9% (rejeição 1037) —
 *     por isso o modo é IGNORADO com SIEG_TP_AMB=1 (segurança/rollback);
 *   - CST 000 (ind_gIBSCBS=1) + cClassTrib 000001 (tabela IT 2025.002 v1.71);
 *   - vItem/vNFTot/IBSCBSTot já emitidos (v1.2.59+, autorizados em produção — XML 75676).
 *
 * v1.2.101 (19/12/2026) — Marcus: "CBS substitui PIS/COFINS e nem está aparecendo na NF":
 *   - em HOMOLOGAÇÃO o modo ajl2027 é o DEFAULT (sem env — o env foi esquecido 2x e a
 *     NF 75682 saiu com CBS 0,9% e PIS 16,50/COFINS 76,00); escape hatch NFE_CBS_MODO=padrao;
 *   - PIS/COFINS como CST 08 "Sem incidência" (PISNT/COFINSNT, SEM valores) e totais
 *     vPIS/vCOFINS 0,00 no ICMSTot — v1.2.102: a omissão total foi revertida pela
 *     rejeição 745 REAL ("NF-e sem grupo do PIS", NF 75683): em 2026 o grupo é
 *     obrigatório; a substituição pela CBS é representada pelo CST 08;
 *   - base da CBS = vProd − vICMS (PIS/COFINS ignorados mesmo se a linha os trouxer);
 *   - DANFE passa a exibir BASE IBS/CBS | VALOR IBS | VALOR CBS | TOTAL NFTOT (vNFTot);
 *   - PRODUÇÃO (tpAmb=1) INTACTA: 0,9%/0,1% + PIS/COFINS mantidos.
 *
 * v1.2.103/104/105 (19/12/2026) — Marcus: "O valor total da NF incluir o CBS — ele é
 *   como o IPI" / depois: "o valor total da NF-e é pra ser 1.093,28". v1.2.103 somou
 *   só vCBS (1.092,40) → REJEITADA 610 REAL ("vNF informado 1092.40, calculado
 *   1000.00" — em 2026 a autorizadora soma pelo modelo vigente). v1.2.104 voltou a
 *   1.000,00 por data de emissão e AUTORIZOU (75684 reemitida). v1.2.105, instrução
 *   do Marcus: o vNF do modo ajl2027 soma vCBS + vIBS SEMPRE (por fora como o IPI,
 *   fórmula da NT 2025.002) → 1.093,28, mesmo em 2026 — o total completo da reforma
 *   na NF. Escape NFE_VNF_REFORMA=off volta ao 1.000,00 (se a 610 voltar, é esse o
 *   motivo — a SEFAZ em 2026 soma pelo modelo antigo). vNFValue do sieg-odoo-emit.js
 *   segue a mesma regra (pagamentos/duplicatas/boletos batem com o vNF — soma(vPag)
 *   ≠ vNF rejeita). DANFE: rótulo TOTAL NFTOT mantido.
 *
 * v1.2.110 (21/12/2026) — Marcus, NF 75717: "era pra sair faturamento normal (como
 *   no dia 18 de dezembro) se mCBS e IBS na NF, não pode ter". O padrão-2026
 *   (0,9%/0,1%) AINDA emitia os grupos IBSCBS/IBSCBSTot/vNFTot (desde a v1.2.59) e o
 *   DANFE desenhava o bloco IBS/CBS por ser guiado pelo XML. Agora a emissão NORMAL
 *   de produção vai APENAS com PIS/COFINS: XML sem IBSCBS (grupo OPCIONAL no leiaute
 *   vigente — imposto = ... IBSCBS? — e a SEFAZ autorizou produção sem ele até a
 *   v1.2.59), sem IBSCBSTot/vNFTot/vItem e DANFE sem o bloco IBS/CBS. Os grupos só
 *   voltam no teste armado (NFE_TESTE_REFORMA=1 — mesma trava do tpAmb/modo da
 *   v1.2.109); cfg.ibsCbs=false desliga até no teste armado.
 *
 * Execução: node scripts/test-cbs-ajl.js
 */
var path = require('path');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..');
var nfe = require(path.join(ROOT, 'services/sieg-nfe-xml.js'));
var calcIbsCbsItem = nfe.calcIbsCbsItem, resolveCbsParams = nfe.resolveCbsParams, gerarXmlNFe = nfe.gerarXmlNFe;

var ok = 0, fail = 0;
function chk(cond, nome, extra) {
  if (cond) { ok++; console.log('  [OK] ' + nome + (extra ? ' — ' + extra : '')); }
  else { fail++; console.log('  [FALHOU] ' + nome + (extra ? ' — ' + extra : '')); process.exitCode = 1; }
}
function limpaEnv() {
  delete process.env.NFE_CBS_MODO; delete process.env.NFE_P_CBS;
  delete process.env.NFE_P_IBS_UF; delete process.env.NFE_P_IBS_MUN;
  delete process.env.NFE_IBSCBS; delete process.env.SIEG_TP_AMB; delete process.env.NFE_TESTE_REFORMA; delete process.env.NFE_TP_AMB;
  delete process.env.NFE_VNF_REFORMA;
}
// linha do EXEMPLO do documento de teste: produto 1000, ICMS 12% embutido, PIS/COFINS 0,00
function linhaInbraell() {
  return [{ default_code: 'INB1', product_name: 'PRODUTO TESTE CBS (INBRAELL)', ncm: '72191200', cfop: '5102', uom: 'UN',
    qty: 1, price_unit: 1000, price_subtotal: 1000, csosn: '', cst_icms: '00', mod_bc: '3',
    vbc_icms: '1000.00', vicms: '120.00', picms: '12.00',
    cst_pis: '01', vbc_pis: '1000.00', ppis: '0.00', vpis: '0.00',
    cst_cofins: '01', vbc_cofins: '1000.00', pcofins: '0.00', vcofins: '0.00',
    cst_ipi: '99', vbc_ipi: '0', pipi: '0', vipi: '0', cenq: '999', peso_unitario: 0 }];
}
var company = {
  cnpj_cpf: '22603750000190', legal_name: 'AJL COMERCIO ATACADISTA DE FERRAGENS E FERRAMENTAS LTDA',
  name: 'AJL', street: 'Avenida Juscelino Kubitschek de Oliveira', number: '7525',
  street2: 'Cidade Industrial', city: 'Curitiba', state: 'PR', zip: '81350160',
  state_ibge: '41', city_ibge_code: '4106902', inscr_est: '9032009877', crt: '3', phone: '4132100000',
};
var partner = {
  cnpj_cpf: '12345678000199', legal_name: 'INBRAELL INDUSTRIA BRASILEIRA DE ELETROCALHAS LTDA', xNome: 'INBRAELL INDUSTRIA BRASILEIRA DE ELETROCALHAS LTDA',
  street: 'Rua Teste', number: '100', street2: 'Centro', city: 'Curitiba', state: 'PR', zip: '80000000',
  city_ibge_code: '4106902', inscr_est: '12345678-01', email: 'teste@teste.com',
};
var order = { name: 'TESTE-CBS', number: '88888', date_order: '2026-12-19T12:00:00Z', amount_total: 1000,
  note: '', obs_nfe: '', sale_order_number: 'S00002', forma_pagamento: 'BOLETO', forma_pagamento_label: 'BOLETO' };
var pagamentos = [{ indPag: '0', tPag: '15', vPag: '1093.28' }];
var cfgHom = { serie: '100', tpAmb: '2', natOp: 'Venda de Mercadoria', mod: '55' };

console.log('== 1. resolveCbsParams — NOVO DEFAULT v1.2.101: premissa AJL em homologação SEM env ==');
limpaEnv();
var p = resolveCbsParams({});
chk(p.modo === '' && p.pCBS === 0.9 && p.pIBSUF === 0.1 && p.pIBSMun === 0, '1.1 ROLLBACK 19/12 (Marcus: emissão normal pré-CBS): modo ajl2027 NÃO é mais default — sem env sai o comportamento 2026 (0,9% + PIS/COFINS reais)');
chk(p.pisCofinsSubstituidos === false, '1.2 PIS/COFINS reais mantidos no default (cálculo CBS desligado)');
limpaEnv(); process.env.NFE_CBS_MODO = 'padrao';
p = resolveCbsParams({});
chk(p.modo === '' && p.pCBS === 0.9 && p.pIBSUF === 0.1 && p.pIBSMun === 0 && p.pisCofinsSubstituidos === false, '1.3 NFE_CBS_MODO=padrao: idem (comportamento 2026 explícito)');
chk(p.homolog === false, '1.4 ROLLBACK: sem SIEG_TP_AMB o default do tpAmb voltou a ser PRODUÇÃO (1) — para testes em homologação, setar SIEG_TP_AMB=2');

console.log('== 2. resolveCbsParams — modo ajl2027 + trava de produção ==');
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1';
p = resolveCbsParams({});
chk(p.modo === 'ajl2027', '2.1 modo ajl2027 ativo em tpAmb=2');
chk(p.pCBS === 10.5 && p.pIBSUF === 0.05 && p.pIBSMun === 0.05, '2.2 alíquotas 2027: CBS 10,50 | IBSUF 0,05 | IBSMun 0,05 (UB56-10 Exc.6 / UB18-10 Exc.3 / UB37-10 Exc.3)');
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '1';
p = resolveCbsParams({});
chk(p.modo === '' && p.pCBS === 0.9 && p.pIBSUF === 0.1 && p.pIBSMun === 0, '2.3 SEGURANÇA: ajl2027 IGNORADO em produção (SIEG_TP_AMB=1) — UB56-10 exige 0,9% em 2025/2026 (1037)');
limpaEnv(); process.env.NFE_CBS_MODO = 'AJL2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1';
p = resolveCbsParams({});
chk(p.modo === 'ajl2027', '2.4 modo case-insensitive/trim (AJL2027)');
limpaEnv(); process.env.NFE_CBS_MODO = 'lixo';
p = resolveCbsParams({});
chk(p.modo === '' && p.pCBS === 0.9, '2.5 ROLLBACK: modo desconhecido ("lixo") → comportamento 2026 (ajl2027 só com env explícito)');
limpaEnv(); process.env.NFE_CBS_MODO = 'PADRAO';
p = resolveCbsParams({});
chk(p.modo === '' && p.pCBS === 0.9, '2.5b PADRAO case-insensitive → escape hatch (2026)');
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1'; process.env.NFE_P_CBS = '9.99';
p = resolveCbsParams({});
chk(p.pCBS === 9.99, '2.6 env NFE_P_CBS explícito vence o default do modo');
delete process.env.NFE_P_CBS;
p = resolveCbsParams({ pCBS: '8.88', tpAmb: '2' });
chk(p.pCBS === 8.88, '2.7 cfg.pCBS explícito vence (chamador tem prioridade)');

console.log('== 3. calcIbsCbsItem — EXEMPLO DA PREMISSA (1000 / ICMS 12% / base 880) ==');
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1';
var item = calcIbsCbsItem(linhaInbraell()[0], 1000, { tpAmb: '2' });
chk(item.vBC === '880.00', '3.1 base CBS = vProd − vICMS (PIS/COFINS substituídos) = 880,00', item.vBC);
chk(item.vCBS === '92.40' && item.vIBSUF === '0.44' && item.vIBSMun === '0.44' && item.vIBS === '0.88', '3.2 com NFE_CBS_MODO=ajl2027 explícito: premissa 92,40 / 0,88 (10,50%/0,05%/0,05% sobre 880)', 'vCBS=' + item.vCBS);
chk(item.cst === '000' && item.cClassTrib === '000001', '3.3 CST 000 + cClassTrib 000001 (IT 2025.002 v1.71)');
limpaEnv(); process.env.NFE_CBS_MODO = 'padrao';
item = calcIbsCbsItem(linhaInbraell()[0], 1000, { tpAmb: '2' });
chk(item.vBC === '880.00' && item.vCBS === '7.92' && item.vIBSUF === '0.88' && item.vIBSMun === '0.00', '3.4 escape hatch padrao: vCBS 7,92 | IBSUF 0,88 | IBSMun 0,00 (2026 intacto)', 'vCBS=' + item.vCBS);
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1';
item = calcIbsCbsItem(linhaInbraell()[0], 1000, { tpAmb: '2' });
chk(item.pCBS === '10.5000' && item.vCBS === '92.40', '3.5 PREMISSA (modo explícito): vCBS = 880 × 10,50% = 92,40', item.vCBS);
chk(item.vIBSUF === '0.44' && item.vIBSMun === '0.44' && item.vIBS === '0.88', '3.6 IBS 2027: 0,44 (UF) + 0,44 (Mun) = 0,88');
chk(item.modoCbs === 'ajl2027', '3.7 modoCbs propagado no item');
var linhaPisReal = Object.assign({}, linhaInbraell()[0], { vpis: '16.50', ppis: '1.65', vcofins: '76.00', pcofins: '7.60' });
item = calcIbsCbsItem(linhaPisReal, 1000, { tpAmb: '2' });
chk(item.vBC === '880.00' && item.vCBS === '92.40', '3.8 linha com PIS/COFINS REAIS (16,50/76,00): base segue 880,00 — PIS/COFINS IGNORADOS no modo ajl2027', item.vBC);

console.log('== 4. XML completo ajl2027 (homologação) — NFE_VNF_REFORMA=on (opt-in: fórmula por fora) ==');
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1'; process.env.NFE_VNF_REFORMA = 'on';
var xml = gerarXmlNFe({
  company: company, partner: partner, order: order, lines: linhaInbraell(), pagamentos: pagamentos,
  duplicatas: [{ dVenc: '2027-01-18', vDup: '1093.28' }],
  config: cfgHom, tipo: 'nfe',
});
chk(xml && xml.indexOf('<infNFe') > 0, '4.1 XML gerado');
chk(xml.indexOf('<vNF>1093.28</vNF>') > 0, '4.2 NFE_VNF_REFORMA=on: vNF = vProd + vCBS + vIBS = 1.093,28 (fórmula por fora da NT 2025.002 — OPT-IN, a autorizadora de 2026 recusa com 610)', '1093.28');
chk(xml.indexOf('<vItem>1000.00</vItem>') > 0, '4.3 vItem informado (VB01-05: obrigatório com gIBSCBS a partir de 29/03/2027 — enviado desde já)');
chk(xml.indexOf('<vNFTot>1093.28</vNFTot>') > 0, '4.4 vNFTot = vNF (CBS/IBS já dentro) + vIS 0,00 = 1.093,28 (DANFE exibe TOTAL NFTOT)', '1093.28');
chk(xml.indexOf('<vPag>1093.28</vPag>') > 0 && xml.indexOf('<vDup>1093.28</vDup>') > 0, '4.4b pagamentos/duplicatas = vNF 1.093,28 (soma(vPag) ≠ vNF rejeita — buildPagamentoInfo reescala para o vNF fiscal)');chk(xml.indexOf('<CST>000</CST><cClassTrib>000001</cClassTrib>') > 0, '4.5 item: CST 000 + cClassTrib 000001');
chk(xml.indexOf('<gCBS><pCBS>10.5000</pCBS><vCBS>92.40</vCBS></gCBS>') > 0, '4.6 item: gCBS pCBS 10,50% → vCBS 92,40 (PREMISSA APLICADA)');
chk(xml.indexOf('<gIBSUF><pIBSUF>0.0500</pIBSUF><vIBSUF>0.44</vIBSUF></gIBSUF>') > 0, '4.7 item: gIBSUF 0,05% → 0,44');
chk(xml.indexOf('<gIBSMun><pIBSMun>0.0500</pIBSMun><vIBSMun>0.44</vIBSMun></gIBSMun>') > 0, '4.8 item: gIBSMun 0,05% → 0,44');
chk(xml.indexOf('<vIBS>0.88</vIBS>') > 0, '4.9 item: vIBS = 0,88 (UB54a: soma UF+Mun)');
chk(xml.indexOf('<vBCIBSCBS>880.00</vBCIBSCBS>') > 0, '4.10 IBSCBSTot: vBCIBSCBS = 880,00');
chk((xml.match(/<vCBS>92.40<\/vCBS>/g) || []).length === 2, '4.11 vCBS 92,40 no item E no IBSCBSTot (W56-10: total = soma dos itens)', '2 ocorrências');
chk(xml.indexOf('<vIBS>0.88</vIBS>') > 0 && (xml.match(/<vIBS>0\.88<\/vIBS>/g) || []).length === 2, '4.12 vIBS 0,88 no item E no IBSCBSTot (W47-10)');
chk(xml.indexOf('<PIS><PISNT><CST>08</CST></PISNT></PIS>') > 0 && xml.indexOf('<COFINS><COFINSNT><CST>08</CST></COFINSNT></COFINS>') > 0, '4.13 PIS/COFINS CST 08 Sem incidência — grupo PRESENTE (rejeição 745 NF 75683) e SEM valores (CBS substitui)');
chk(xml.indexOf('<PISNT><CST>08</CST><vBC>') === -1 && xml.indexOf('<COFINSNT><CST>08</CST><vBC>') === -1, '4.13b PISNT/COFINSNT sem campos de valor (substituição pela CBS — nada de PIS/COFINS devido)');
chk(xml.indexOf('<vPIS>0.00</vPIS>') > 0 && xml.indexOf('<vCOFINS>0.00</vCOFINS>') > 0, '4.14 ICMSTot mantém as TAGS vPIS/vCOFINS com 0,00 (W12/W13 obrigatórias no XSD, valores zerados)');
chk(xml.indexOf('<tpAmb>2</tpAmb>') > 0, '4.15 tpAmb=2 (homologação)');
chk(xml.indexOf('indTransicao408') === -1, '4.16 SEM indTransicao408 (exige pCBS=0 — não serve para a premissa de 10,50%)');
chk(xml.indexOf('<xNome>NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL</xNome>') > 0, '4.17 dest.xNome = texto padrão SEFAZ em tpAmb=2 (cStat 598 — caso NF 75682)');
chk(xml.indexOf('INBRAELL INDUSTRIA BRASILEIRA') === -1, '4.18 nome real do cliente NÃO vai no XML em homologação');
fs.writeFileSync('/tmp/nfe_cbs_ajl2027.xml', xml);
console.log('  XML salvo em /tmp/nfe_cbs_ajl2027.xml (' + xml.length + ' bytes)');

console.log('== 4b. vNF — DEFAULT (modelo vigente: a forma que a SEFAZ AUTORIZA em 2026) ==');
limpaEnv(); process.env.NFE_CBS_MODO = 'ajl2027'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1';
var xmlOff = gerarXmlNFe({
  company: company, partner: partner, order: order, lines: linhaInbraell(),
  pagamentos: [{ indPag: '0', tPag: '15', vPag: '1000.00' }],
  duplicatas: [{ dVenc: '2027-01-18', vDup: '1000.00' }],
  config: cfgHom, tipo: 'nfe',
});
chk(xmlOff.indexOf('<vNF>1000.00</vNF>') > 0, '4b.1 DEFAULT (sem env): vNF 1.000,00 pelo modelo vigente — a forma que a SEFAZ AUTORIZA (610 em 8 tentativas com o total somado: 14:01/14:36/14:57/15:01/15:21×3)');
chk(xmlOff.indexOf('<vNFTot>1093.28</vNFTot>') > 0, '4b.2 mesmo com vNF clássico, o total por fora segue no vNFTot = 1.093,28 (campo aceito — a 75683/75684 autorizaram com ele)');
chk(xmlOff.indexOf('<vPag>1000.00</vPag>') > 0, '4b.3 pagamentos reescalados para o vNF fiscal 1.000,00');
limpaEnv();

console.log('== 5. Regressão — emissão NORMAL de produção (v1.2.110): SEM mCBS/IBS no XML — apenas PIS/COFINS ==');
limpaEnv();
var xmlPadrao = gerarXmlNFe({
  company: company, partner: partner, order: order, lines: linhaInbraell(), pagamentos: pagamentos,
  duplicatas: [{ dVenc: '2027-01-18', vDup: '1000.00' }],
  config: { serie: '100', tpAmb: '1', natOp: 'Venda de Mercadoria', mod: '55' }, tipo: 'nfe',
});
chk(xmlPadrao.indexOf('<IBSCBS>') === -1, '5.1 v1.2.110 (NF 75717): produção SEM o grupo IBSCBS por item — nada de mCBS/IBS no XML');
chk(xmlPadrao.indexOf('<IBSCBSTot>') === -1 && xmlPadrao.indexOf('<vNFTot>') === -1 && xmlPadrao.indexOf('<vItem>') === -1, '5.2 SEM IBSCBSTot/vNFTot/vItem — e o DANFE não desenha o bloco IBS/CBS (é guiado pelo XML)');
chk(xmlPadrao.indexOf('<pCBS>') === -1 && xmlPadrao.indexOf('<gCBS>') === -1 && xmlPadrao.indexOf('<gIBSUF>') === -1, '5.3 SEM gCBS 0,90/gIBSUF 0,10 — as alíquotas 0,9/0,1 só existem no teste armado');
chk(xmlPadrao.indexOf('<tpAmb>1</tpAmb>') > 0, '5.4 tpAmb=1 (produção)');
chk(xmlPadrao.indexOf('<PIS>') > 0 && xmlPadrao.indexOf('<COFINS>') > 0, '5.5 produção: PIS/COFINS PRESENTES no item (faturamento apenas com PIS/COFINS)');
chk(xmlPadrao.indexOf('<vNF>1000.00</vNF>') > 0, '5.6 vNF clássico 1.000,00 (CBS/IBS não existem na emissão normal — nada soma)');
fs.writeFileSync('/tmp/nfe_cbs_padrao.xml', xmlPadrao);

console.log('== 5b. Cenário que gerou a 75717 (padrão 0,9/0,1 COM grupos) — só arma com NFE_TESTE_REFORMA=1 ==');
limpaEnv(); process.env.NFE_TESTE_REFORMA = '1'; process.env.SIEG_TP_AMB = '1';
var xmlPadraoArmado = gerarXmlNFe({
  company: company, partner: partner, order: order, lines: linhaInbraell(), pagamentos: pagamentos,
  duplicatas: [{ dVenc: '2027-01-18', vDup: '1000.00' }],
  config: { serie: '100', tpAmb: '1', natOp: 'Venda de Mercadoria', mod: '55' }, tipo: 'nfe',
});
chk(xmlPadraoArmado.indexOf('<pCBS>0.9000</pCBS><vCBS>7.92</vCBS>') > 0, '5b.1 trava armada: pCBS 0,90 → vCBS 7,92 (comportamento pré-v1.2.110 preservado PARA O TESTE)');
chk(xmlPadraoArmado.indexOf('<vNFTot>1008.80</vNFTot>') > 0, '5b.2 vNFTot = 1000 + 0,88 + 7,92 = 1.008,80 (só com a trava armada — nunca na emissão normal)');
chk(xmlPadraoArmado.indexOf('<PIS>') > 0 && xmlPadraoArmado.indexOf('<COFINS>') > 0, '5b.3 PIS/COFINS mantidos no modo padrão armado');
limpaEnv();

console.log('== 6. Regressão — NFE_IBSCBS=false remove o grupo (modo "off" p/ ver rejeição 1115 em homologação) ==');
limpaEnv(); process.env.NFE_IBSCBS = 'false'; process.env.SIEG_TP_AMB = '2'; process.env.NFE_TESTE_REFORMA = '1';
var xmlSem = gerarXmlNFe({
  company: company, partner: partner, order: order, lines: linhaInbraell(), pagamentos: pagamentos,
  duplicatas: [{ dVenc: '2027-01-18', vDup: '1000.00' }],
  config: cfgHom, tipo: 'nfe',
});
chk(xmlSem.indexOf('<IBSCBS>') === -1 && xmlSem.indexOf('<IBSCBSTot>') === -1 && xmlSem.indexOf('<vNFTot>') === -1, '6.1 sem IBSCBS/vItem/IBSCBSTot/vNFTot quando NFE_IBSCBS=false');
chk(xmlSem.indexOf('<vNF>1000.00</vNF>') > 0, '6.2 vNF segue 1000,00');
chk(xmlSem.indexOf('<PIS>') > 0 && xmlSem.indexOf('<COFINS>') > 0, '6.3 IBSCBS off: PIS/COFINS mantidos (a omissão só vale com IBSCBS ativo)');

console.log('== 7. cStat 598 — xNome do destinatário por ambiente ==');
chk(xmlPadrao.indexOf('<xNome>INBRAELL INDUSTRIA BRASILEIRA DE ELETROCALHAS LTDA</xNome>') > 0, '7.1 produção (tpAmb=1): nome REAL do cliente no dest (comportamento atual mantido)');
var xmlHom = gerarXmlNFe({
  company: company, partner: partner, order: order, lines: linhaInbraell(), pagamentos: pagamentos,
  duplicatas: [{ dVenc: '2027-01-18', vDup: '1000.00' }],
  config: cfgHom, tipo: 'nfe',
});
chk(xmlHom.indexOf('<xNome>NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL</xNome>') > 0, '7.2 homologação (tpAmb=2): xNome padrão (cStat 598)');
chk(xmlHom.indexOf('NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL') !== xmlHom.indexOf('<dest>'), '7.3 override aplica-se ao dest (não ao emitente)');
chk(xmlHom.indexOf('AJL COMERCIO ATACADISTA DE FERRAGENS E FERRAMENTAS LTDA') > 0, '7.4 emitente mantém a razão social real');

console.log('');
console.log('RESULTADO: ' + ok + ' OK, ' + fail + ' FALHOU');
if (fail > 0) process.exit(1);
