/**
 * CST ICMS MANUAL (AJL 06/11/2026, v1.2.26; CST 51 v1.2.87/88)
 * Campo x_studio_cst_icms editável na fatura (grupo "ICMS Manual (NF-e)"):
 *   vazio/'00' -> automático (regras atuais: CST 00 + regra PR);
 *   40/41/50   -> TODAS as linhas saem com esse CST, SEM destaque de ICMS
 *                 (vBC/vICMS 0, modBC 3, sem CSOSN, sem DIFAL) + cBenef PR800044;
 *   51         -> DIFERIMENTO PARCIAL art. 28 Anexo VIII (v1.2.88 — demanda fatura
 *                 FRISIA 11646/75676): a NF DESTACA ICMS (BC = valor do item,
 *                 alíquota efetiva 12% — env NFE_CST51_PARCIAL_ALIQ) e leva
 *                 cBenef PR830001 (inciso I do art. 28; env NFE_CBENEF_DIFERIMENTO
 *                 sobrepõe). SEFAZ-PR valida CST 51 × cBenef estritamente:
 *                 sem código = rejeição 930 (NF 75676, 18/12); código de outra
 *                 família (ex.: PR800044 industrialização / PR830099 sucatas) =
 *                 rejeição 928. env NFE_CST51_MODO='total' volta ao comportamento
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
 * CST 51 (diferimento) — v1.2.88.
 * PARCIAL (padrão, art. 28 Anexo VIII RICMS-PR): mantém a BC do item e a alíquota
 * já calculada pelo fluxo automático (FRISIA/comercializadora B2B intraestado =
 * 12% via aliquota_icms do parceiro), garante modBC 3 e vICMS = BC × alíq. por
 * linha (consistência 798/799) e injeta cBenef PR830001.
 * TOTAL (env NFE_CST51_MODO='total'): comportamento v1.2.87 — sem destaque e
 * cBenef somente via env (não inventar código).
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
  var aliqDefault = parseFloat(process.env.NFE_CST51_PARCIAL_ALIQ || '12') || 12;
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
        ld.cbenef = cBenef;
      } else if ('cbenef' in ld) {
        delete ld.cbenef;
      }
      continue;
    }
    var bc = parseFloat(ld.vbc_icms || ld.vbc || ld.price_subtotal || 0);
    var aliq = parseFloat(ld.picms) > 0 ? parseFloat(ld.picms) : aliqDefault;
    ld.cst_icms = '51';
    ld.mod_bc = '3';
    ld.csosn = '';
    ld.vbc_icms = round2(bc).toFixed(2);
    ld.picms = aliq.toFixed(2);
    ld.vicms = round2(bc * aliq / 100).toFixed(2);
    ld.difal = 0;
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
