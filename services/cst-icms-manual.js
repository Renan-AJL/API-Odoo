/**
 * CST ICMS MANUAL (AJL 06/11/2026, v1.2.26)
 * Campo x_studio_cst_icms editável na fatura (grupo "ICMS Manual (NF-e)"):
 *   vazio/'00' -> automático (regras atuais: CST 00 + regra PR);
 *   40/41/50   -> TODAS as linhas saem com esse CST, SEM destaque de ICMS
 *                 (vBC/vICMS 0, modBC 3, sem CSOSN, sem DIFAL) + cBenef PR800044;
 *   51         -> DIFERIMENTO: mesmo tratamento sem destaque, porém SEM cBenef
 *                 por padrão (código próprio por artigo do Anexo VIII, família
 *                 PR8300xx — env NFE_CBENEF_DIFERIMENTO p/ o código da contab.);
 *                 XML sai no grupo ICMS51 mínimo (orig+CST, XSD-válido).
 * cBenef PR800044 entra para 40/41/50 quando o EMITENTE é do Paraná
 * (rejeição 930 — NT 2019.001 regra 930_N12-85; tabela oficial SEFAZ-PR).
 * CST 40 sem código de isenção aplicável é sempre rejeitado, então em PR o
 * código é sempre enviado (mesma política do bloco 6b / teste 930 de 30/10).
 * Fundamento: Remessa para industrialização por conta e ordem do adquirente
 * = CST 41, sem destaque (RICMS-PR Anexo VIII, arts. 8 e 9).
 */
var CSTS_SEM_DESTAQUE = ['40', '41', '50', '51'];

function aplicarCstIcmsManualLinhas(linesData, cstManual, ufEmpresa) {
  var cst = String(cstManual || '').replace(/\D/g, '');
  if (CSTS_SEM_DESTAQUE.indexOf(cst) < 0) return 0;
  var uf = String(ufEmpresa || '').toUpperCase();
  // v1.2.87 (CST 51 diferimento — fatura FRISIA 11646): cBenef é POR ARTIGO do
  // Anexo VIII (família PR8300xx — ex.: PR830099 = art. 39, sucatas de metais),
  // cada mercadoria/operação tem o seu. PR800044 é remessa p/ industrialização
  // (CST 40/41/50) e NÃO serve para 51 — código errado dá rejeição 931. Default
  // para 51: SEM cBenef; o código exato da contabilidade entra por
  // env NFE_CBENEF_DIFERIMENTO (se a SEFAZ devolver 930, setar e reemitir).
  var cBenef;
  if (cst === '51') {
    cBenef = (uf === 'PR') ? String(process.env.NFE_CBENEF_DIFERIMENTO || '') : '';
  } else {
    cBenef = (uf === 'PR')
      ? ((process.env.NFE_CBENEF_INDUSTRIALIZACAO != null && process.env.NFE_CBENEF_INDUSTRIALIZACAO !== '')
          ? process.env.NFE_CBENEF_INDUSTRIALIZACAO : 'PR800044')
      : '';
  }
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

module.exports = { aplicarCstIcmsManualLinhas, CSTS_SEM_DESTAQUE };
