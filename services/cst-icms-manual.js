/**
 * CST ICMS MANUAL (AJL 06/11/2026, v1.2.26; CST 51 v1.2.87/88)
 * Campo x_studio_cst_icms editável na fatura (grupo "ICMS Manual (NF-e)"):
 *   vazio/'00' -> automático (regras atuais: CST 00 + regra PR);
 *   40/41/50   -> TODAS as linhas saem com esse CST, SEM destaque de ICMS
 *                 (vBC/vICMS 0, modBC 3, sem CSOSN, sem DIFAL) + cBenef PR800044;
 *   51         -> DIFERIMENTO PARCIAL art. 28 Anexo VIII (v1.2.88/89 — demanda fatura
 *                 FRISIA 11646/75676): pICMS NOMINAL 19% (env NFE_CST51_NOMINAL),
 *                 vICMSOp = BC×pICMS, pDif 36.84 (env NFE_CST51_PDIF), vICMSDif =
 *                 Op×pDif, vICMS = Op−Dif (carga efetiva ≈ 12% destacada) e
 *                 cBenefRBC PR830001 (env NFE_CBENEF_DIFERIMENTO sobrepõe) DENTRO
 *                 do grupo ICMS51. SEFAZ-PR valida CST 51 estritamente: sem código
 *                 = rejeição 930; código de outra família = 928; vICMS>0 sem o
 *                 trio do diferimento = rejeição 929 (18/12, NF 75676).
 *                 v1.2.95 — ordem do grupo corrigida para o XSD VIGENTE (leiauteNFe
 *                 _v4.00 do SVRS, autorizadora da PR, validado lxml 18/12; os 225
 *                 de 18/12 são consistentes com ele): orig, CST, modBC, cBenefRBC,
 *                 vBC, pICMS, vICMSOp, pDif, vICMSDif, vICMS, vBCFCP, pFCP, vFCP,
 *                 pFCPDif, vFCPDif — vICMSDeferred NÃO existe e vFCPDif (0.00)
 *                 é obrigatório. env NFE_CST51_MODO='total' volta ao comportamento
 *                 v1.2.87 (sem destaque, sem cBenef default).
 * cBenef PR800044 entra para 40/41/50 quando o EMITENTE é do Paraná
 * (rejeição 930 — NT 2019.001 regra 930_N12-85; tabela oficial SEFAZ-PR).
 * CST 40 sem código de isenção aplicável é sempre rejeitado, então em PR o
 * código é sempre enviado (mesma política do bloco 6b / teste 930 de 30/10).
 * Fundamento: Remessa para industrialização por conta e ordem do adquirente
 * = CST 41, sem destaque (RICMS-PR Anexo VIII, arts. 8 e 9).
 */
var CSTS_SEM_DESTAQUE = ['40', '41', '50'];
var CSTS_MANUAIS = ['40', '41', '50', '51'];

function round2(v) { return Math.round((parseFloat(v) + Number.EPSILON) * 100) / 100; }

/**
 * CST 51 (diferimento) — v1.2.89.
 * PARCIAL (padrão, art. 28 Anexo VIII RICMS-PR — Alteração 772ª de 13/03/2023):
 * codificação canônica NT 2020.005 — pICMS NOMINAL (19%, env NFE_CST51_NOMINAL),
 * vICMSOp = BC × pICMS (regra 780), pDif = 36.84 (alínea 'a' do art. 28 para
 * alíquota 19%; env NFE_CST51_PDIF), vICMSDif = vICMSOp × pDif (781) e
 * vICMS = vICMSOp − vICMSDif (353) => carga efetiva ≈ 12% destacada.
 * cBenefRBC (PR830001, inciso I do art. 28) vai DENTRO do grupo ICMS51 —
 * prod/<cBenef> (posição Sieg usada p/ 40/41/50) NÃO chega ao ICMS51: NF 75676
 * voltou 930+929 em 18/12 com ele presente. Ordem do grupo no XSD VIGENTE
 * (leiauteNFe_v4.00 SVRS — autorizadora da PR; v1.2.95, validado lxml 18/12;
 * os 225 de 18/12 são consistentes com este leiaute): orig, CST, modBC,
 * cBenefRBC, vBC, pICMS, vICMSOp, pDif, vICMSDif, vICMS, vBCFCP, pFCP, vFCP,
 * pFCPDif, vFCPDif — vICMSDeferred não existe e vFCPDif é obrigatório.
 * TOTAL (env NFE_CST51_MODO='total'): comportamento v1.2.87 — sem destaque e
 * cBenef somente via env (não inventar código).
 * v1.2.96 — o código de benefício vai nas DUAS posições do leiaute vigente:
 * prod/cBenef (det/prod/cBenef — posição que a regra 930 da SEFAZ-PR verifica,
 * como nos CST 40/41/50) e cBenefRBC dentro do ICMS51 (posição do XSD atual).
 */
function aplicarCst51(linesData, uf) {
  var modo = String(process.env.NFE_CST51_MODO || '').trim().toLowerCase();
  var cBenef;
  if (modo === 'total') {
    cBenef = (uf === 'PR') ? String(process.env.NFE_CBENEF_DIFERIMENTO || '') : '';
  } else {
    cBenef = (uf === 'PR')
      ? ((process.env.NFE_CBENEF_DIFERIMENTO != null && process.env.NFE_CBENEF_DIFERIMENTO !== '')
          ? process.env.NFE_CBENEF_DIFERIMENTO : 'PR830001')
      : '';
  }
  var nominal = parseFloat(process.env.NFE_CST51_NOMINAL || '19') || 19;
  var pdif = parseFloat(process.env.NFE_CST51_PDIF || '36.84') || 36.84;
  for (var i = 0; i < linesData.length; i++) {
    var ld = linesData[i];
    if (modo === 'total') {
      ld.cst_icms = '51';
      ld.mod_bc = '3';
      ld.csosn = '';
      ld.vbc_icms = '0.00';
      ld.picms = '0.00';
      ld.vicms = '0.00';
      ld.difal = 0;
      if (cBenef) {
        ld.cbenef_rbc = cBenef;
        ld.cbenef = cBenef;   // v1.2.96: também prod/cBenef (regra 930 SEFAZ-PR)
      } else if ('cbenef_rbc' in ld) {
        delete ld.cbenef_rbc;
      }
      if (cBenef) {
        ld.cbenef = cBenef;
      } else if ('cbenef' in ld) {
        delete ld.cbenef;
      }
      continue;
    }
    var bc = parseFloat(ld.vbc_icms || ld.vbc || ld.price_subtotal || 0);
    var op = round2(bc * nominal / 100);          // vICMSOp  (regra 780)
    var dif = round2(op * pdif / 100);            // vICMSDif (regra 781)
    ld.cst_icms = '51';
    ld.mod_bc = '3';
    ld.csosn = '';
    ld.predbc = '0.00';                           // pRedBC — regra 929 exige o conjunto COMPLETO
                                                  // (modBC, pRedBC, vBC, pICMS, vICMSOp, pDif,
                                                  // vICMSDif): NF 75678 voltou 929 em 22h47 com
                                                  // tudo MENOS pRedBC (o 929 de 20h53 veio com
                                                  // XML mínimo). 0.00 quando não há redução.
    ld.vbc_icms = round2(bc).toFixed(2);
    ld.picms = nominal.toFixed(2);
    ld.vicmsop = op.toFixed(2);
    ld.pdif = pdif.toFixed(2);
    ld.vicmsdif = dif.toFixed(2);
    // v1.2.98: NÃO forçar campos de FCP zerados — a regra 874 da SEFAZ-PR
    // ("Percentual de FCP invalido") rejeitou a NF 75678 às 23h08 com
    // vBCFCP/pFCP/vFCP/pFCPDif/vFCPDif=0.00 dentro do ICMS51. Os campos de FCP
    // são OPCIONAIS no leiaute vigente (a análise do consultor sem FCP valida
    // no XSD) e os 225 de 21h44/21h51/22h38 eram erros de ORDEM, não de campo
    // obrigatório. Só sobrescrever se a linha realmente tiver FCP — aqui não
    // tocamos em nada que já venha preenchido com valores reais.
    ld.vicms = round2(op - dif).toFixed(2);       // vICMS    (regra 353: Op - Dif)
    ld.difal = 0;
    if (cBenef) {
      ld.cbenef_rbc = cBenef;
      // v1.2.96: prod/cBenef TAMBÉM é enviado — a regra 930 da SEFAZ-PR ("CST
      // com benefício fiscal e não informado o código") verifica o cBenef na
      // posição PROD (como nos CST 40/41/50, que passam assim) e IGNOROU o
      // cBenefRBC do ICMS51: NF 75678 voltou 930 2x em 18/12 22h38 com o
      // cBenefRBC presente e schema-válido. As duas posições coexistem no
      // leiaute vigente (det/prod/cBenef e ICMS51/cBenefRBC).
    } else if ('cbenef_rbc' in ld) {
      delete ld.cbenef_rbc;
    }
    if (cBenef) {
      ld.cbenef = cBenef;
    } else if ('cbenef' in ld) {
      delete ld.cbenef;
    }
  }
  return linesData.length;
}

function aplicarCstIcmsManualLinhas(linesData, cstManual, ufEmpresa) {
  var cst = String(cstManual || '').replace(/\D/g, '');
  if (CSTS_MANUAIS.indexOf(cst) < 0) return 0;
  var uf = String(ufEmpresa || '').toUpperCase();
  if (cst === '51') return aplicarCst51(linesData, uf);
  // 40/41/50: sem destaque + cBenef PR800044 em PR (política always-send)
  var cBenef = (uf === 'PR')
    ? ((process.env.NFE_CBENEF_INDUSTRIALIZACAO != null && process.env.NFE_CBENEF_INDUSTRIALIZACAO !== '')
        ? process.env.NFE_CBENEF_INDUSTRIALIZACAO : 'PR800044')
    : '';
  for (var i = 0; i < linesData.length; i++) {
    var ld = linesData[i];
    ld.cst_icms = cst;
    ld.mod_bc = '3';
    ld.csosn = '';
    ld.vbc_icms = '0.00';
    ld.picms = '0.00';
    ld.vicms = '0.00';
    ld.difal = 0;
    if (cBenef) {
      ld.cbenef = cBenef;
    } else if ('cbenef' in ld) {
      delete ld.cbenef;
    }
  }
  return linesData.length;
}

module.exports = { aplicarCstIcmsManualLinhas, CSTS_SEM_DESTAQUE, CSTS_MANUAIS };
