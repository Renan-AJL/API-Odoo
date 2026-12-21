/**
 * services/sieg-nfe-xml.js — Gerador de XML NF-e v4.00 a partir de dados Odoo
 * 
 * Gera o <NFe> para envio ao SIEG via POST /api/v1/send-xml
 * O SIEG adiciona: XMLDSig (assinatura) + envia à SEFAZ + retorna nfeProc
 * 
 * Baseado no XML real emitido pela AJL via SIEG (29/07/2026)
 */

const NFE_NS = 'http://www.portalfiscal.inf.br/nfe';

// PADRÃO AJL 23/10/2026: saneamento TString para TODO texto da NF-e
// (rejeições 225 na NFe 00073124 e 00073133 — zero-width do WhatsApp,
// quebras de linha no infCpl, chars fora do Latin-1)
var saneiaTextoNFe = require('./nfe-texto').saneiaTextoNFe;

/**
 * Extrai numero do logradouro quando o campo 'number' esta vazio/S/N.
 * Odoo frequentemente armazena o endereco completo no campo 'street':
 *   "Avenida Juscelino Kubitschek de Oliveira, 7525"
 *   "Rua Bom Jesus, 212"
 *   "Rua Augusta, 1200 Sala 53"
 * Retorna { street, number }
 */
function parseStreetNumber(street, number) {
  if (!street) return { street: '', number: number || 'S/N' };
  // Se ja tem numero valido, retorna como esta
  if (number && number !== 'S/N' && String(number).trim() !== '') {
    return { street: street, number: String(number) };
  }
  // Padrão 1: "Logradouro, NNNN" (virgula + espaco + numero)
  var m = street.match(/^(.+?),\s*(\d+[\w]?(?:\s*[A-Za-zÀ-ÿ]+)?)\s*$/);
  if (m) return { street: m[1].trim(), number: m[2].trim() };
  // Padrao 2: "Logradouro, NNNN complemento" (virgula + numero + complemento)
  m = street.match(/^(.+?),\s*(\d+)\s+(.+)$/);
  if (m) return { street: m[1].trim(), number: m[2].trim() };
  // Padrao 3: "Logradouro NNNN" (espaco + numero no final, sem virgula)
  m = street.match(/^(.+?)\s+(\d+)\s*$/);
  if (m) return { street: m[1].trim(), number: m[2].trim() };
  // Nenhum padrao encontrado
  return { street: street, number: number || 'S/N' };
}

/**
 * Preenche campos de endereço comuns (emit/dest)
 */
function xmlEndereco(end, tagPrefix) {
  if (!end) return '';
  // Separar logradouro e numero
  var parsed = parseStreetNumber(end.street || end.xLgr || '', end.number || end.nro);
  const parts = [];
  parts.push(`    <${tagPrefix}>`);
  parts.push(`      <xLgr>${esc(parsed.street)}</xLgr>`);
  parts.push(`      <nro>${esc(parsed.number)}</nro>`);
  // xBairro é OBRIGATÓRIO no schema NF-e 4.00 (enderDest/enderEmit) — não tem
  // minOccurs=0. Se o bairro (street2) estiver vazio no cadastro do cliente,
  // omitir o elemento faz o cMun aparecer fora de ordem → rejeição 225
  // (cvc-complex-type.2.4.a). Fallback "." (TString aceita 1 char; prática
  // padrão SEFAZ para campo desconhecido). Caso NFe 00073857 (S04545).
  parts.push(`      <xBairro>${esc(end.street2 || end.xBairro || '.')}</xBairro>`);
  parts.push(`      <cMun>${esc(String(end.city_ibge_code || end.cMun || ''))}</cMun>`);
  parts.push(`      <xMun>${esc(end.city || end.xMun || '')}</xMun>`);
  parts.push(`      <UF>${esc(end.state || end.UF || '')}</UF>`);
  parts.push(`      <CEP>${cepFmt(end.zip || end.CEP || '')}</CEP>`);
  parts.push(`      <cPais>1058</cPais>`);
  parts.push(`      <xPais>Brasil</xPais>`);
  if (end.phone || end.fone) {
    parts.push(`      <fone>${foneFmt(end.phone || end.fone || '')}</fone>`);
  }
  parts.push(`    </${tagPrefix}>`);
  return parts.join('\n');
}

/**
 * AJL 21/10/2026 — DIFAL (rejeicao cStat 694 "Nao informado o grupo de ICMS
 * para a UF de destino"): venda INTERESTADUAL para NAO contribuinte (indIEDest=9,
 * consumidor final) EXIGE o grupo <ICMSUFDest> por item + vFCPUFDest/vICMSUFDest
 * no ICMSTot (NT 2015.003 / Convênio ICMS 93/2015).
 * Tabela de aliquota interna de ICMS por UF de destino (valores padrao 2026).
 * Override opcional: cfg.pICMSUFDest (por emissao).
 */
const ICMS_INTERNO_UF = {
  PR: 19.5, SC: 17, RS: 17, SP: 18, MG: 18, RJ: 20, ES: 17,
  MS: 17, MT: 17, GO: 19, DF: 18,
  BA: 18, SE: 19, AL: 19, PE: 18, PB: 19, RN: 18, CE: 18, PI: 19, MA: 22,
  PA: 17, AM: 18, AP: 18, RR: 19, AC: 17.5, TO: 19, RO: 19.5,
};
// ICMS interestadual: 12% Sul/Sudeste, 7% Norte/Nordeste/Centro-Oeste (mesma regra do emissor)
const UFS_SUL_SUDESTE = ['PR', 'SC', 'RS', 'SP', 'MG', 'RJ', 'ES'];

/**
 * Calcula os dados do grupo ICMSUFDest para UMA linha, quando aplicavel:
 * operacao interestadual + destinatario nao contribuinte (indIEDest=9) +
 * linha tributada (pICMS>0 ou CSOSN; isentas 40/41/50/51 nao levam DIFAL).
 * Retorna null quando NAO aplicavel.
 */
function calcIcmsUfDestItem(line, company, partner, cfg, indIEDest) {
  const ufEmit = String(company.state || company.UF || '').toUpperCase();
  const ufDest = String(partner.state || partner.UF || '').toUpperCase();
  if (!ufEmit || !ufDest || ufEmit === ufDest) return null;
  if (indIEDest !== '9') return null; // DIFAL so p/ nao contribuinte
  const cstNum = String(line.cst_icms || '').replace(/\D/g, '');
  const comIcms = parseFloat(line.picms || 0) > 0 || String(line.csosn || '') !== '';
  if (!comIcms || ['40', '41', '50', '51'].includes(cstNum)) return null;
  const pIcmsUfDest = parseFloat(cfg.pICMSUFDest) || ICMS_INTERNO_UF[ufDest] || 18;
  const pIcmsInter = parseFloat(line.picms || 0) > 0
    ? parseFloat(line.picms)
    : (UFS_SUL_SUDESTE.includes(ufDest) ? 12 : 7);
  const vBcUfDest = round2(parseFloat(line.vbc_icms || line.vbc || line.price_subtotal || 0));
  // NT 2015.003 + NT 2019.001 / LC 190-2020: pICMSInterPart = percentual do DIFAL
  // destinado a UF de DESTINO, validado pela SEFAZ contra o ANO da data de emissao
  // (rejeicao 699): 2015=20.00 | 2016=40.00 | 2017=60.00 | 2018=80.00 | 2019+ = 100.00.
  // Para 2026 o valor OBRIGATORIO e 100.00.
  const pIcmsInterPart = 100; // 2019+: 100.00 (100% do DIFAL para a UF de destino) — rejeicao 699
  // vICMSUFDest = DIFAL integral x partilha do destino (100%): vBCUFDest x (aliq interna UF dest - aliq interestadual)
  const vIcmsUfDest = round2(vBcUfDest * (pIcmsUfDest - pIcmsInter) * pIcmsInterPart / 10000);
  // vICMSUFRemet = DIFAL x partilha da ORIGEM (100 - pICMSInterPart)/100 = 0% desde 2019.
  // Tag OBRIGATORIA no XSD (min=1) porem o VALOR e sempre 0.00 desde 2019 — informar
  // valor > 0 gera a rejeicao 816 "Valor do ICMS Interestadual para UF do Remetente
  // difere do calculado [Valor Informado: X Valor Calculado: 0.00]".
  const vIcmsUfRemet = 0;
  return {
    vBCUFDest: vBcUfDest,
    pFCPUFDest: 0, // produto fora da lista do Fundo de Combate a Pobreza da UF destino
    pICMSUFDest: pIcmsUfDest,
    pICMSInter: pIcmsInter,
    pICMSInterPart: pIcmsInterPart,
    vFCPUFDest: 0,
    vICMSUFDest: vIcmsUfDest < 0 ? 0 : vIcmsUfDest,
    vICMSUFRemet: vIcmsUfRemet,
  };
}

/**
 * Gera bloco de impostos por item — dinâmico baseado nos dados reais do Odoo
 * Suporta: ICMS (Simples Nacional CSOSN / Regime Normal CST), PIS, COFINS
 */
function xmlImpostoItem(line, crt, ibsInfo, difal, cbsSubstitui) {
  const csosn  = line.csosn  || '';
  const cstIcms = line.cst_icms || '';
  const orig   = line.orig   || '0';
  const modBC  = line.mod_bc || '';
  const vBC    = num(line.vbc_icms  || line.vbc  || '0.00');
  const vICMS  = num(line.vicms || '0.00');
  const pICMS  = num(line.picms || '0.00');
  const cstPis   = line.cst_pis   || '01';
  const baseItem = line.vbc_icms || line.vbc || line.price_subtotal || 0;
  const vBCPis   = num(line.vbc_pis   || baseItem || '0.00');
  const pPis     = num(line.ppis      || line.pis_aliquota || '0.00');
  const vPIS     = num(line.vpis      || '0.00');
  const cstCof   = line.cst_cofins || '01';
  const vBCCof   = num(line.vbc_cofins || baseItem || '0.00');
  const pCofins  = num(line.pcofins    || line.cofins_aliquota || '0.00');
  const vCOFINS  = num(line.vcofins    || '0.00');

  // --- ICMS ---
  // Mapeamento CSOSN → Grupo XSD (NT 2024.001 / NF-e 4.00):
  //   CSOSN 101 → ICMSSN101
  //   CSOSN 102,103,300,400 → ICMSSN102
  //   CSOSN 201 → ICMSSN201
  //   CSOSN 202,203 → ICMSSN202
  //   CSOSN 500 → ICMSSN500
  //   CSOSN 900 → ICMSSN900
  let icmsBlock = '';
  if (csosn) {
    const csosnNum = csosn.replace(/\D/g, '');
    let tag = 'ICMSSN102'; // fallback
    if (csosnNum === '101') {
      tag = 'ICMSSN101';
    } else if (['102','103','300','400'].includes(csosnNum)) {
      tag = 'ICMSSN102';
    } else if (csosnNum === '201') {
      tag = 'ICMSSN201';
    } else if (['202','203'].includes(csosnNum)) {
      tag = 'ICMSSN202';
    } else if (csosnNum === '500') {
      tag = 'ICMSSN500';
    } else if (csosnNum === '900') {
      tag = 'ICMSSN900';
    }

    if (csosnNum === '900') {
      icmsBlock = `<ICMS><${tag}><orig>${orig}</orig><CSOSN>${csosn}</CSOSN><vICMS>${vICMS}</vICMS><vBC>${vBC}</vBC><pICMS>${pICMS}</pICMS></${tag}></ICMS>`;
    } else {
      icmsBlock = `<ICMS><${tag}><orig>${orig}</orig><CSOSN>${csosn}</CSOSN></${tag}></ICMS>`;
    }
  } else if (cstIcms) {
    // Regime Normal: CST 00-90
    const cstNum = String(cstIcms).replace(/\D/g, '');
    let tag = 'ICMS' + cstNum;
    if (['00','10','20','30','40','41','50','51','60','70','90'].includes(cstNum)) {
      tag = 'ICMS' + cstNum;
      // AJL 30/10/2026 (rejeicao 225 NFe 00073368 — "Invalid content ... element ICMS41"):
      // o XSD NAO tem tag ICMS41 nem ICMS50 — CST 41 (nao tributada) e CST 50 (suspensao)
      // compartilham o grupo ICMS40 ("40 - Isenta / 41 - Nao tributada / 50 - Suspensao").
      if (cstNum === '41' || cstNum === '50') tag = 'ICMS40';
    } else {
      tag = 'ICMS00';
    }
    // AJL 30/10/2026 (rejeicao 225 NFe 00073368, ICMS 0% manual — coluna ~2057 em <modBC>):
    // o XSD oficial por grupo e RIGIDO:
    //   ICMS40/41/50: SOMENTE orig + CST (+ bloco opcional vICMSDeson/motDesICMS) —
    //     modBC/vBC/pICMS/vICMS sao PROIBIDOS (cvc-complex-type.2.4.a).
    //   ICMS51 (diferimento): orig + CST e tudo o mais OPCIONAL — bloco minimo valido.
    //   CSTs tributados (00/10/90...): bloco completo obrigatorio/valido.
    if (cstNum === '10' && (parseFloat(line.vbcst) || 0) > 0) {
      // AJL 24/11/2026 (v1.2.44): ST ICMS manual (CST 10, services/st-icms-manual.js).
      // Ordem do XSD oficial ICMS10: orig, CST, modBC, vBC, pICMS, vICMS,
      // (vBCFCP/pFCP/vFCP), modBCST, pMVAST, (pRedBCST), vBCST, pICMSST, vICMSST.
      icmsBlock = `<ICMS><ICMS10><orig>${orig}</orig><CST>10</CST><modBC>${modBC || '3'}</modBC><vBC>${vBC}</vBC><pICMS>${pICMS}</pICMS><vICMS>${vICMS}</vICMS><modBCST>${line.modbcst || '4'}</modBCST><pMVAST>${num(line.pmvast || '0')}</pMVAST><vBCST>${num(line.vbcst)}</vBCST><pICMSST>${num(line.picmsst || '0')}</pICMSST><vICMSST>${num(line.vicmsst || '0')}</vICMSST></ICMS10></ICMS>`;
    } else if (cstNum === '10') {
      // CST 10 SEM dados de ST = XML invalido (XSD exige vBCST/vICMSST) — aborta
      // com mensagem de negocio em vez de mandar rejeicao 225 para a SEFAZ.
      throw new Error('Item com CST 10 (ST) sem dados de ST (vBCST/vICMSST). Ative o campo ST da fatura com MVA ST (%) e Alíq. ICMS ST (%) preenchidos, ou use CST 00.');
    } else if (cstNum === '51') {
      // v1.2.89 (art. 28 Anexo VIII — diferimento PARCIAL): quando a linha traz
      // ICMS a destacar, o grupo ICMS51 sai COMPLETO com o trio do diferimento
      // (vICMSOp/pDif/vICMSDif — NT 2020.005; regra 929 exige quando vICMS>0) e
      // cBenefRBC DENTRO do grupo (prod/<cBenef>, posição Sieg dos 40/41/50, NÃO
      // chega ao ICMS51 — NF 75676 voltou 930 em 18/12 com ele presente).
      // v1.2.95: ORDEM DO XSD VIGENTE (leiauteNFe_v4.00 do SVRS — autorizadora da
      // SEFAZ-PR; baixado de dfe-portal.svrs.rs.gov.br e validado com lxml em
      // 18/12; as rejeições 225 de 18/12 são consistentes com este leiaute):
      //   orig, CST, modBC, cBenefRBC, vBC, pICMS, vICMSOp, pDif, vICMSDif,
      //   vICMS, vBCFCP, pFCP, vFCP, pFCPDif, vFCPDif, (vFCPEfet).
      // — o trio do diferimento fica ENTRE pICMS e vICMS (vICMSOp/pDif/vICMSDif
      //   são opcionais e vICMS vem DEPOIS deles; por isso v1.2.92 passou até
      //   vICMS e só quebrou em vICMSOp);
      // — vICMSDeferred NÃO existe no leiaute vigente (v1.2.90/91 enviavam e o
      //   grupo nem chegou a ser avaliado por causa do 225 em cBenefRBC);
      // — vFCPDif é OBRIGATÓRIO após pFCPDif (o 225 de 21h51 parou em pFCPDif);
      // — cBenefRBC vai ANTES de vBC (o 225 de 21h25/21h31 provou que depois de
      //   vBC o XSD espera pICMS).
      // v1.2.97: pRedBC=0.00 ENTRE modBC e cBenefRBC — a regra 929 da SEFAZ-PR
      // exige o conjunto COMPLETO modBC+pRedBC+vBC+pICMS+vICMSOp+pDif+vICMSDif
      // (929 de 22h47 veio com tudo MENOS pRedBC). Em v1.2.90 o pRedBC foi
      // tentado DEPOIS do cBenefRBC/vBC e deu 225; a posição correta é esta
      // (XSD: modBC?, pRedBC?, cBenefRBC?).
      // Modo total (valores zerados) = bloco mínimo orig+CST (+cBenefRBC via env).
      // — FCP: v1.2.98 NÃO emite os campos de FCP quando não há FCP real —
      //   a regra 874 da SEFAZ-PR ("Percentual de FCP invalido", 23h08) rejeitou
      //   o quarteto zerado dentro do ICMS51; os campos são OPCIONAIS no leiaute
      //   (XML sem FCP valida no XSD) e os 225 anteriores eram de ORDEM.
      const temIcms51 = parseFloat(pICMS) > 0;
      const cbr = line.cbenef_rbc ? `<cBenefRBC>${esc(String(line.cbenef_rbc))}</cBenefRBC>` : '';
      if (temIcms51) {
        const prb = line.predbc ? `<pRedBC>${num(line.predbc)}</pRedBC>` : '';
        const op = line.vicmsop ? `<vICMSOp>${num(line.vicmsop)}</vICMSOp>` : '';
        const pd = line.pdif ? `<pDif>${num(line.pdif)}</pDif>` : '';
        const vd = line.vicmsdif ? `<vICMSDif>${num(line.vicmsdif)}</vICMSDif>` : '';
        const temFcp51 = parseFloat(line.vbcfcp) > 0 || parseFloat(line.pfcp) > 0 || parseFloat(line.pfcpdif) > 0;
        const fcp = temFcp51 ? `<vBCFCP>${num(line.vbcfcp || '0')}</vBCFCP><pFCP>${num(line.pfcp || '0')}</pFCP><vFCP>${num(line.vfcp || '0')}</vFCP><pFCPDif>${num(line.pfcpdif || '0')}</pFCPDif><vFCPDif>${num(line.vfcpdif || '0')}</vFCPDif>` : '';
        icmsBlock = `<ICMS><ICMS51><orig>${orig}</orig><CST>${cstIcms}</CST><modBC>${modBC || '3'}</modBC>${prb}${cbr}<vBC>${vBC}</vBC><pICMS>${pICMS}</pICMS>${op}${pd}${vd}<vICMS>${vICMS}</vICMS>${fcp}</ICMS51></ICMS>`;
      } else {
        icmsBlock = `<ICMS><ICMS51><orig>${orig}</orig><CST>${cstIcms}</CST>${cbr}</ICMS51></ICMS>`;
      }
    } else if (['40','41','50'].includes(cstNum)) {
      icmsBlock = `<ICMS><${tag}><orig>${orig}</orig><CST>${cstIcms}</CST></${tag}></ICMS>`;
    } else {
      icmsBlock = `<ICMS><${tag}><orig>${orig}</orig><CST>${cstIcms}</CST><modBC>${modBC || '0'}</modBC><vBC>${vBC}</vBC><pICMS>${pICMS}</pICMS><vICMS>${vICMS}</vICMS></${tag}></ICMS>`;
    }
  } else {
    // Fallback CSOSN 103
    icmsBlock = `<ICMS><ICMSSN102><orig>${orig}</orig><CSOSN>103</CSOSN></ICMSSN102></ICMS>`;
  }

  // --- DIFAL (AJL 21/10/2026, cStat 694): grupo ICMSUFDest ---
  // ATENCAO (22/10/2026): ICMSUFDest NAO fica dentro do grupo <ICMS> (rejeicao 225,
  // cvc-complex-type.2.4.d "Invalid content was found starting with element
  // 'ICMSUFDest'. No child element is expected at this point").
  // Ordem do XSD oficial 4.00 atualizado (PROCERGS 2025) e pl10v130:
  //   imposto = vTotTrib?, choice(ICMS+IPI+II | ISSQN)?, PIS?, PISST?, COFINS?,
  //             COFINSST?, ICMSUFDest?, IS?, IBSCBS?
  // Ou seja: ICMSUFDest vem DEPOIS de COFINS (irmao do ICMS), nunca dentro de <ICMS>.
  let difalBlock = '';
  if (difal) {
    difalBlock = `<ICMSUFDest>`
      + `<vBCUFDest>${num(difal.vBCUFDest)}</vBCUFDest>`
      + `<pFCPUFDest>${num(difal.pFCPUFDest)}</pFCPUFDest>`
      + `<pICMSUFDest>${num(difal.pICMSUFDest)}</pICMSUFDest>`
      + `<pICMSInter>${num(difal.pICMSInter)}</pICMSInter>`
      + `<pICMSInterPart>${num(difal.pICMSInterPart)}</pICMSInterPart>`
      + `<vFCPUFDest>${num(difal.vFCPUFDest)}</vFCPUFDest>`
      + `<vICMSUFDest>${num(difal.vICMSUFDest)}</vICMSUFDest>`
      + `<vICMSUFRemet>${num(difal.vICMSUFRemet)}</vICMSUFRemet>`
      + `</ICMSUFDest>`;
  }

  // --- PIS ---
  // 19/12/2026 (rejeição 745 real na NF 75683): "NF-e sem grupo do PIS" — em 2026
  // (transição) o grupo PIS/COFINS é OBRIGATÓRIO na NF-e, não pode ser omitido.
  // No modo ajl2027 (premissa: a CBS SUBSTITUI PIS/COFINS — LC 214/25, vigência 2027)
  // o grupo é emitido como CST 08 "Sem incidência da contribuição" via PISNT/COFINSNT:
  // presente para o validador, SEM qualquer campo de valor (totais vPIS/vCOFINS 0,00).
  // Produção/2026: mantidos como hoje (CST da linha).
  // PISAliq: CST 01,02,03 | PISNT: CST 04,05,06,07,08,09 | PISOutr: CST 49,50,51,...
  let pisBlock = '';
  if (cbsSubstitui) {
    pisBlock = `<PIS><PISNT><CST>08</CST></PISNT></PIS>`;
  } else {
  const pisCstNum = String(cstPis).replace(/\D/g, '');
  if (['04','05','06','07','08','09'].includes(pisCstNum)) {
    pisBlock = `<PIS><PISNT><CST>${cstPis}</CST></PISNT></PIS>`;
  } else if (['01','02','03'].includes(pisCstNum)) {
    pisBlock = `<PIS><PISAliq><CST>${cstPis}</CST><vBC>${vBCPis}</vBC><pPIS>${pPis}</pPIS><vPIS>${vPIS}</vPIS></PISAliq></PIS>`;
  } else {
    pisBlock = `<PIS><PISOutr><CST>${cstPis}</CST><vBC>${vBCPis}</vBC><pPIS>${pPis}</pPIS><vPIS>${vPIS}</vPIS></PISOutr></PIS>`;
  }
  }

  // --- COFINS ---
  let cofinsBlock = '';
  if (cbsSubstitui) {
    cofinsBlock = `<COFINS><COFINSNT><CST>08</CST></COFINSNT></COFINS>`;
  } else {
  // COFINSAliq: CST 01,02,03 | COFINSNT: CST 04,05,06,07,08,09 | COFINSOutr: CST 49,50,51,...
  const cofCstNum = String(cstCof).replace(/\D/g, '');
  if (['04','05','06','07','08','09'].includes(cofCstNum)) {
    cofinsBlock = `<COFINS><COFINSNT><CST>${cstCof}</CST></COFINSNT></COFINS>`;
  } else if (['01','02','03'].includes(cofCstNum)) {
    cofinsBlock = `<COFINS><COFINSAliq><CST>${cstCof}</CST><vBC>${vBCCof}</vBC><pCOFINS>${pCofins}</pCOFINS><vCOFINS>${vCOFINS}</vCOFINS></COFINSAliq></COFINS>`;
  } else {
    cofinsBlock = `<COFINS><COFINSOutr><CST>${cstCof}</CST><vBC>${vBCCof}</vBC><pCOFINS>${pCofins}</pCOFINS><vCOFINS>${vCOFINS}</vCOFINS></COFINSOutr></COFINS>`;
  }
  }

  // --- IPI ---
  // Emitir IPI quando o Odoo fornecer CST IPI do item (CRT 3=Lucro Real, ou qualquer CRT com cst_ipi definido)
  // v2.0: Tambem emite para Simples Nacional (CRT 1) quando cst_ipi esta definido
  let ipiBlock = '';
  if (line.cst_ipi) {
    const cstIpi = String(line.cst_ipi).replace(/\D/g, '').padStart(2, '0');
    const vBCIpi = num(line.vbc_ipi || '0.00');
    const pIpi   = num4(line.pipi || '0.00');
    const vIpi   = num(line.vipi || '0.00');
    const cEnq   = line.cenq || '999';
    if (['51','52','53','54','55'].includes(cstIpi)) {
      ipiBlock = `<IPI><cEnq>${cEnq}</cEnq><IPINT><CST>${cstIpi}</CST></IPINT></IPI>`;
    } else if (['00','49','50','99'].includes(cstIpi)) {
      ipiBlock = `<IPI><cEnq>${cEnq}</cEnq><IPITrib><CST>${cstIpi}</CST><vBC>${vBCIpi}</vBC><pIPI>${pIpi}</pIPI><vIPI>${vIpi}</vIPI></IPITrib></IPI>`;
    }
  }

  // --- IBS/CBS (Reforma Tributaria): OPCIONAL no leiaute vigente (imposto = ... IBSCBS?) —
  // emitido SOMENTE no teste armado (NFE_TESTE_REFORMA=1). A emissão normal de produção
  // vai APENAS com PIS/COFINS (v1.2.110 — NF 75717: mCBS/IBS não podem aparecer).
  let ibsBlock = '';
  if (ibsInfo) {
    ibsBlock = `<IBSCBS><CST>${ibsInfo.cst}</CST><cClassTrib>${ibsInfo.cClassTrib}</cClassTrib>`
      + `<gIBSCBS><vBC>${ibsInfo.vBC}</vBC>`
      + `<gIBSUF><pIBSUF>${ibsInfo.pIBSUF}</pIBSUF><vIBSUF>${ibsInfo.vIBSUF}</vIBSUF></gIBSUF>`
      + `<gIBSMun><pIBSMun>${ibsInfo.pIBSMun}</pIBSMun><vIBSMun>${ibsInfo.vIBSMun}</vIBSMun></gIBSMun>`
      + `<vIBS>${ibsInfo.vIBS}</vIBS>`
      + `<gCBS><pCBS>${ibsInfo.pCBS}</pCBS><vCBS>${ibsInfo.vCBS}</vCBS></gCBS>`
      + `</gIBSCBS></IBSCBS>`;
  }

  // NT2024/004 (IBSCBS): o schema PR-v4_9_86 nao aceita <vTrib> como filho de <imposto>
  // quando IBSCBS esta presente. A informacao de tributos flui pelo proprio IBS/CBS.
  // Ordem exigida pelo XSD: ICMS → IPI → PIS → COFINS → ICMSUFDest (DIFAL) → IBSCBS
  return `<imposto>${icmsBlock}${ipiBlock}${pisBlock}${cofinsBlock}${difalBlock}${ibsBlock}</imposto>`;
}

/**
 * Resolve as aliquotas IBS/CBS conforme o modo de teste da Reforma (AJL dez/2026).
 *
 * NFE_CBS_MODO (ou cfg.cbsModo):
 *   'ajl2027'   — premissa do teste AJL (homologacao, dez/2026): CBS 10,50% sobre
 *                 (vProd − vICMS) com IBS 2027 (UF 0,05% + Mun 0,05%, art. 344 da
 *                 LC 214/25). pCBS 10,50% = aliquota de referencia da CBS em 2027
 *                 (Resolucao Senado nº 61/2026, aprovada em 09/12/2026). PIS/COFINS
 *                 vao como CST 08 "Sem incidência" (PISNT/COFINSNT, sem valores) —
 *                 a CBS os SUBSTITUI (vigência 2027); o grupo é obrigatório em 2026
 *                 (rejeição 745 "NF-e sem grupo do PIS" — NF 75683).
 *                 Lastro na NT 2025.002 v1.61: UB56-10 Excecao 6 ("Em Homologacao,
 *                 em 2026, aceitar tambem a aliquota da CBS de 2027 para testes"),
 *                 UB18-10 Excecao 3 e UB37-10 Excecao 3 (IBS UF/Mun 2027: 0,05%).
 *   '' / 'padrao' / 'off' / '2026' — comportamento 2026: pCBS 0,9% | pIBSUF 0,1% |
 *                 pIBSMun 0% + PIS/COFINS mantidos (arts. 343/346 da LC 214/25;
 *                 UB56-10 / UB18-10 / UB37-10 da NT 2025.002 v1.61).
 *
 * ROLLBACK 19/12/2026 (Marcus — emissão normal pré-CBS): o modo 'ajl2027' NÃO é
 * mais default em NENHUM ambiente — exige NFE_CBS_MODO=ajl2027 explícito (e
 * segue ignorado em produção, UB56-10/rejeição 1037). O default do tpAmb voltou
 * a ser 1 (produção): SIEG_TP_AMB=2 para homologação de testes.
 *
 * SEGURANCA (rollback): em PRODUCAO (SIEG_TP_AMB=1) o modo 'ajl2027' e IGNORADO —
 * a UB56-10 exige pCBS 0,9% em documentos de 2025/2026 (rejeicao 1037), entao segue
 * com as aliquotas padrao E PIS/COFINS INTACTOS. Env explicito (NFE_P_CBS /
 * NFE_P_IBS_UF / NFE_P_IBS_MUN) sempre vence os defaults do modo.
 */
function resolveCbsParams(cfg) {
  const modo = String(cfg.cbsModo != null ? cfg.cbsModo : (process.env.NFE_CBS_MODO || '')).trim().toLowerCase();
  // trava de teste da reforma (v1.2.109 — os envs do teste ficaram setados no
  // Render e não podem ser removidos de fora): sem NFE_TESTE_REFORMA=1 a emissão
  // é PRODUÇÃO e o modo '' — o teste só arma com o env novo.
  const armado = String(process.env.NFE_TESTE_REFORMA || '').trim() === '1';
  const tpAmb = String(cfg.tpAmb != null ? cfg.tpAmb : (armado ? (process.env.SIEG_TP_AMB || process.env.NFE_TP_AMB || '2') : '1'));
  const homolog = tpAmb === '2';
  // ROLLBACK: o modo ajl2027 NÃO é mais default em homologação — exige
  // NFE_CBS_MODO=ajl2027 EXPLICITAMENTE (o cálculo CBS/IBS 10,50%/0,05%/0,05%
  // fica desligado por padrão, como antes da saga de 19/12) E a trava armada.
  let modoAtivo = false;
  if (modo === 'ajl2027') {
    if (homolog && armado) {
      modoAtivo = true;
    } else {
      console.log('[NFE-XML] [CBS] NFE_CBS_MODO=ajl2027 IGNORADO' + (homolog ? '' : ': SIEG_TP_AMB=1 (producao)') + ' — UB56-10 exige pCBS 0,9% em 2025/2026 (rejeicao 1037). Aliquotas padrao e PIS/COFINS mantidos.');
    }
  }
  const defs = modoAtivo
    ? { pIBSUF: '0.05', pIBSMun: '0.05', pCBS: '10.50' }
    : { pIBSUF: '0.10', pIBSMun: '0.00', pCBS: '0.90' };
  const pIBSUF  = parseFloat(cfg.pIBSUF  != null ? cfg.pIBSUF  : (process.env.NFE_P_IBS_UF  || defs.pIBSUF));
  const pIBSMun = parseFloat(cfg.pIBSMun != null ? cfg.pIBSMun : (process.env.NFE_P_IBS_MUN || defs.pIBSMun));
  const pCBS    = parseFloat(cfg.pCBS    != null ? cfg.pCBS    : (process.env.NFE_P_CBS     || defs.pCBS));
  return { modo: modoAtivo ? 'ajl2027' : '', modoSolicitado: modo, homolog: homolog, pIBSUF: pIBSUF, pIBSMun: pIBSMun, pCBS: pCBS, pisCofinsSubstituidos: modoAtivo };
}

/**
 * Calcula IBS/CBS de um item conforme o padrao do XML real da AJL:
 *   vBC = vProd - ICMS - PIS - COFINS (tributos "por dentro" excluidos)
 *   vIBSUF = vBC * pIBSUF% | vIBSMun = vBC * pIBSMun% | vCBS = vBC * pCBS%
 * Aliquotas resolvidas por resolveCbsParams (NFE_CBS_MODO).
 * Exemplo da premissa AJL (modo ajl2027): vProd 1000, ICMS 12% = 120 → vBC 880;
 *   vCBS = 880 x 10,50% = 92,40 (Resolucao Senado 61/2026); IBS 2027: 0,44 + 0,44 = 0,88.
 */
function calcIbsCbsItem(line, vProdNum, cfg) {
  const cbs = resolveCbsParams(cfg);
  const pIBSUF  = cbs.pIBSUF;
  const pIBSMun = cbs.pIBSMun;
  const pCBS    = cbs.pCBS;
  const vICMS   = parseFloat(line.vicms   || 0) || 0;
  // Modo ajl2027: a CBS SUBSTITUI PIS/COFINS (vigencia 2027) — mesmo que a linha
  // chegue com PIS/COFINS calculados (fluxo padrao 1,65%/7,6%), a base da CBS
  // considera 0 (premissa AJL: base = vProd − vICMS = 880 para a fatura de 1.000).
  const vPIS    = cbs.modo === 'ajl2027' ? 0 : (parseFloat(line.vpis    || 0) || 0);
  const vCOFINS = cbs.modo === 'ajl2027' ? 0 : (parseFloat(line.vcofins || 0) || 0);
  let base = vProdNum - vICMS - vPIS - vCOFINS;
  if (!(base > 0)) base = vProdNum;
  const vIBSUF  = round2(base * pIBSUF  / 100);
  const vIBSMun = round2(base * pIBSMun / 100);
  const vCBS    = round2(base * pCBS    / 100);
  return {
    cst: line.cst_ibscbs || cfg.cstIBSCBS || '000',
    cClassTrib: line.cclass_trib || cfg.cClassTrib || '000001',
    vBCNum: round2(base),
    vBC: num(base),
    pIBSUF: num4(pIBSUF), vIBSUF: num(vIBSUF), vIBSUFNum: vIBSUF,
    pIBSMun: num4(pIBSMun), vIBSMun: num(vIBSMun), vIBSMunNum: vIBSMun,
    vIBS: num(vIBSUF + vIBSMun), vIBSNum: round2(vIBSUF + vIBSMun),
    pCBS: num4(pCBS), vCBS: num(vCBS), vCBSNum: vCBS,
    modoCbs: cbs.modo,
  };
}

function round2(n) { return Math.round((parseFloat(n) || 0) * 100) / 100; }

/**
 * Gera XML NF-e completo a partir dos dados extraidos do Odoo
 * 
 * @param {Object} data - Dados do Odoo (sale.order + company + partner + lines)
 * @param {Object} data.company - Dados da empresa (emitente)
 * @param {Object} data.partner - Dados do cliente (destinatario)
 * @param {Object} data.order - Dados do pedido
 * @param {Array}  data.lines - Linhas do pedido (produtos)
 * @param {Array}  [data.duplicatas] - Parcelas de cobranca
 * @param {Array}  [data.pagamentos] - Pagamentos recebidos
 * @param {Object} [data.config] - Configuracoes adicionais
 * @returns {string} XML string do <NFe>
 */
function gerarXmlNFe(data) {
  const { company, partner, order, lines, config: cfg = {} } = data;
  const dup = data.duplicatas || [];
  const pag = data.pagamentos || [];

  // === Validacao de campos obrigatorios ===
  const cUF = company.state_ibge || '41';
  const cNF = randomCnf();
  const serie = cfg.serie || '100';
  const nNF = String(order.number || order.name || '1').replace(/\D/g, '');
  const dhEmi = formatDh(order.date_order || new Date().toISOString());
  const tpNF = '1'; // saida
  const idDest = calcIdDest(company.state || company.UF, partner.state || partner.UF);
  const cMunFG = company.city_ibge_code || '';
  const armadoReforma = String(process.env.NFE_TESTE_REFORMA || '').trim() === '1';
  const tpAmb = cfg.tpAmb || (armadoReforma ? (process.env.SIEG_TP_AMB || '2') : '1'); // 1=producao (default inviolável — rollback v1.2.109), 2=homologacao só com NFE_TESTE_REFORMA=1
  const finNFe = cfg.finNFe || '1'; // 1=normal
  // indFinal: '1' quando consumidor final OU quando nao contribuinte (indIEDest=9)
  // Regra SEFAZ cStat 696: operacao com nao contribuinte DEVE ter indFinal=1
  const _indIEDestCalc = calcIndIEDest(partner);
  const indFinal = (partner.is_consumer || partner.indFinal || _indIEDestCalc === '9') ? '1' : '0';
  const indPres = cfg.indPres || process.env.NFE_IND_PRES || '9'; // 9=operacao nao presencial, outros
  // indIntermed obrigatorio quando indPres = 2, 3, 4 ou 9 (NT2015.003 / cStat 434 SEFAZ PR).
  // AJL 04/11/2026: cfg.indIntermed EXPLICITO vence (transferencia sai com
  // <indIntermed>0</indIntermed> mesmo com indPres 0 — igual ao XML modelo
  // autorizado SEFAZ SC 422609...562740).
  const indIntermed = (cfg.indIntermed !== undefined && cfg.indIntermed !== null && String(cfg.indIntermed) !== '')
    ? String(cfg.indIntermed)
    : (['2', '3', '4', '9'].includes(String(indPres)) ? '0' : null);
  // v1.2.110 (21/12/2026 — Marcus, NF 75717 faturou com mCBS/IBS visíveis): a emissão
  // NORMAL de produção fica SEM os grupos IBSCBS por item e SEM IBSCBSTot/vNFTot no XML
  // (e, por consequência, sem o bloco IBS/CBS no DANFE) — faturamento APENAS com
  // PIS/COFINS, como antes da v1.2.59. O grupo é OPCIONAL no leiaute vigente
  // (imposto = ... IBSCBS?) e a SEFAZ autorizou produção sem ele até a v1.2.59.
  // O teste da reforma (grupos IBSCBS com as alíquotas 0,9/0,1 ou 10,50/0,05/0,05)
  // só arma com NFE_TESTE_REFORMA=1 — mesma trava do tpAmb/modo (v1.2.109).
  // cfg.ibsCbs=false desliga até no teste armado; NADA mais religa em produção.
  const _armadoIbs = String(process.env.NFE_TESTE_REFORMA || '').trim() === '1';
  const ibsCbsAtivo = _armadoIbs && String(cfg.ibsCbs != null ? cfg.ibsCbs : (process.env.NFE_IBSCBS || 'true')) !== 'false';
  const verProc = cfg.verProc || 'Odoo19-SIEG-1.0';

  // === VALIDACAO DETALHADA POR CAMPO ===
  var xmlErrors = [];
  var xmlWarnings = [];

  console.log('[NFE-XML] ========== VALIDACAO CAMPOS XML ==========');

  // --- Emitente ---
  console.log('[NFE-XML] [EMITENTE]');
  logField('cUF', cUF);
  logField('CNPJ', onlyNum(company.cnpj_cpf), !onlyNum(company.cnpj_cpf));
  logField('xNome', company.legal_name || company.xNome, !(company.legal_name || company.xNome));
  logField('xFant', company.name || company.xFant);
  logField('xLgr', company.street, !company.street);
  logField('nro', company.number || 'S/N');
  logField('xBairro', company.street2, !company.street2);
  logField('cMun', company.city_ibge_code, !company.city_ibge_code);
  logField('xMun', company.city, !company.city);
  logField('UF', company.state, !company.state);
  logField('CEP', company.zip, !company.zip);
  logField('fone', company.phone);
  logField('IE', company.inscr_est, !company.inscr_est);
  logField('CRT', company.crt || '1');

  if (!onlyNum(company.cnpj_cpf)) xmlErrors.push('CNPJ emitente vazio');
  if (!company.inscr_est) xmlErrors.push('IE emitente vazia');
  if (!company.street) xmlErrors.push('Logradouro emitente vazio');
  if (!company.city_ibge_code) xmlErrors.push('cMunFG/cMun emitente vazio');
  // v1.2.76 (17/12/2026 — NFe 00075556): xMun vazio gera rejeicao 225 SEFAZ
  // (cvc-pattern-valid: Value '' for type xMun TEndereco) — era apenas WARNING
  // e o XML ia com <xMun/>. Promovido a ERRO BLOQUEANTE (nao envia XML sabidamente
  // rejeitavel — mesmo principio do fix 30/10 da NFe 00073379).
  if (!company.city) xmlErrors.push('xMun emitente vazio (Cidade da empresa no cadastro)');
  if (!company.state) xmlErrors.push('UF emitente vazia');

  // --- Destinatario ---
  console.log('[NFE-XML] [DESTINATARIO]');
  var docDest2 = onlyNum(partner.cnpj_cpf || '');
  logField('CNPJ/CPF', docDest2, !docDest2);
  logField('xNome', partner.xNome || partner.legal_name, !(partner.xNome || partner.legal_name)); // 30/10: usa NOME DO CADASTRO do cliente (xNome), nao Razao Social — demanda Marcus
  logField('xLgr', partner.street, !partner.street);
  logField('nro', partner.number || 'S/N');
  logField('xBairro', partner.street2, !partner.street2);
  logField('cMun', partner.city_ibge_code, !partner.city_ibge_code);
  logField('xMun', partner.city, !partner.city);
  logField('UF', partner.state, !partner.state);
  logField('CEP', partner.zip, !partner.zip);
  logField('fone', partner.phone);
  logField('email', partner.email);

  if (!docDest2) xmlErrors.push('CNPJ/CPF destinatario vazio');
  if (!(partner.xNome || partner.legal_name)) xmlErrors.push('Nome destinatario vazio'); // 30/10: nome do cadastro primeiro
  if (!partner.street) xmlErrors.push('Logradouro destinatario vazio');
  if (!partner.city_ibge_code) xmlErrors.push('cMun destinatario vazio');
  // v1.2.76 (17/12/2026 — NFe 00075556 RENATHA): campo Cidade (char) do cliente
  // vazio no cadastro — com cMun preenchido via x_studio_codigo_municipio, o XML
  // passava nas checagens (cMun ok) mas ia com <xMun/> VAZIO e a SEFAZ devolvia
  // 225 cvc-pattern-valid (TEndereco xMun). Agora BLOQUEIA com mensagem clara
  // ANTES de enviar (o correto e preencher a Cidade do cliente no cadastro).
  if (!partner.city) xmlErrors.push('xMun destinatario vazio — preencha o campo CIDADE do cliente no cadastro dele e reemita');
  if (!partner.state) xmlErrors.push('UF destinatario vazia');

  // IE destinatário: log info (validacao já feita pelo calcIndIEDest)
  var destIeVal = (partner.inscr_est || '').replace(/\D/g, '');
  var destIeDisplay = '';
  if (destIeVal && destIeVal.length >= 2) {
    destIeDisplay = destIeVal; // IE numerica valida
  } else if (docDest2.length === 14) {
    destIeDisplay = '(vazio — indIEDest=2, isento)';
  } else {
    destIeDisplay = '(vazio — indIEDest=9, nao contribuinte)';
  }
  logField('IE', destIeDisplay, false);
  logField('indIEDest', _indIEDestCalc);

  // --- IDE ---
  console.log('[NFE-XML] [IDE]');
  logField('cMunFG', cMunFG, !cMunFG);
  logField('natOp', cfg.natOp || 'Venda de Mercadoria');
  logField('serie', serie);
  logField('nNF', nNF);
  logField('dhEmi', dhEmi);
  logField('tpAmb', tpAmb);
  logField('mod', cfg.mod || '55');

  if (!cMunFG) xmlErrors.push('cMunFG vazio (empresa sem codigo IBGE da cidade)');

  // --- Itens (linhas) ---
  lines.forEach(function(l, i) {
    console.log('[NFE-XML] [ITEM ' + (i+1) + ']');
    logField('  cProd', l.cProd || l.default_code, !(l.cProd || l.default_code));
    logField('  xProd', l.xProd || l.product_name);
    logField('  NCM', l.ncm || l.NCM, !(l.ncm || l.NCM));
    logField('  CFOP', l.cfop || '5102');
    logField('  uCom', l.uom || 'UN');
    logField('  qCom', l.qty);
    logField('  vUnCom', l.price_unit);
    logField('  vProd', l.price_subtotal || (l.qty * l.price_unit));
    logField('  CSOSN', l.csosn || '');
    logField('  CST_ICMS', l.cst_icms || '(vazio - usara CSOSN)');
    logField('  vICMS', l.vicms || '0.00');
    logField('  CST_PIS', l.cst_pis || '01');
    logField('  vPIS', l.vpis || '0.00');
    logField('  CST_COFINS', l.cst_cofins || '01');
    logField('  vCOFINS', l.vcofins || '0.00');

    if (!(l.ncm || l.NCM)) xmlErrors.push('NCM vazio no item ' + (i+1) + ' (' + (l.xProd || l.product_name || '?') + ')');
    if (!(l.cProd || l.default_code)) xmlWarnings.push('cProd vazio no item ' + (i+1) + ' (codigo interno do produto)');
  });

  // --- Totais / Pagamento ---
  // Calcular vProdTotal antes da validacao (usado nos logs)
  var vProdTotal = 0;
  for (var vi = 0; vi < lines.length; vi++) {
    vProdTotal += parseFloat(lines[vi].price_subtotal || (lines[vi].qty * lines[vi].price_unit));
  }
  console.log('[NFE-XML] [TOTAIS]');
  logField('vNF', order.amount_total || vProdTotal);
  logField('vProd', vProdTotal);
  if (pag.length > 0) {
    logField('tPag', pag[0].tPag || '15');
    logField('vPag', pag[0].vPag);
  } else {
    xmlWarnings.push('Nenhum pagamento informado (bloco <pag> vazio)');
  }

  // --- Resumo da validacao ---
  console.log('[NFE-XML] ========== RESUMO VALIDACAO ==========');
  if (xmlErrors.length > 0) {
    console.error('[NFE-XML] *** ERROS (' + xmlErrors.length + ') — XML provavelmente sera REJEITADO ***');
    for (var e = 0; e < xmlErrors.length; e++) {
      console.error('[NFE-XML]   ERRO: ' + xmlErrors[e]);
    }
    // 30/10/2026 (rejeicao 225 NFe 00073379 ANA FLAVIA — cMun/CPF vazios):
    // NAO mais enviar XML sabidamente rejeitavel. Antes so logava e seguia —
    // o XML ia com <cMun/> e <CPF>00000000000</CPF> e a SEFAZ devolvia 225
    // (cvc-pattern-valid '[0-9]{7}' / CPF zerado). Aborta ANTES de montar/enviar
    // com mensagem clara que cai no chatter da fatura (safeUpdateError).
    throw new Error('XML NF-e bloqueado — dados obrigatorios ausentes: ' +
      xmlErrors.join('; ') + '. Corrija o cadastro (fatura/parceiro) e reemita.');
  }
  if (xmlWarnings.length > 0) {
    console.warn('[NFE-XML] *** AVISOS (' + xmlWarnings.length + ') ***');
    for (var w = 0; w < xmlWarnings.length; w++) {
      console.warn('[NFE-XML]   AVISO: ' + xmlWarnings[w]);
    }
  }
  if (xmlErrors.length === 0 && xmlWarnings.length === 0) {
    console.log('[NFE-XML] Todos os campos validados com sucesso!');
  }
  console.log('[NFE-XML] ========================================');

  // Calcular cDV e adicionar Id na infNFe (obrigatorio pelo schema NF-e 4.00)
  var tpEmis = '1';
  var accessKey = calcAccessKey(cUF, dhEmi, company.cnpj_cpf, '55', serie, nNF, tpEmis, cNF);
  var cDV = accessKey[43];
  console.log('[NFE-XML] cDV calculado: ' + cDV + ' (chave sem DV: ' + accessKey.slice(0, 43) + ')');

  // === NFref (AJL 04/11/2026 — Transferência entre lojas CFOP 6152) ===
  // NFs referenciadas via <NFref><refNFe>...</refNFe></NFref> DENTRO do <ide>
  // (depois de verProc — ordem do XSD). Fonte: cfg.nfrefChaves /
  // data.nfrefChaves / cfg.nfs_referenciadas / data.nfs_referenciadas (array ou
  // TEXTO LIVRE — extrai todas as sequencias de 44 digitos). Uso:
  //  - IDA (Floripa -> Matriz): referencia as NFs de venda a ordem entregues na
  //    Matriz (fornecedor, CFOP 5122/6122/6123);
  //  - RETORNO: referencia a chave da NF de ida (6152).
  var nfrefBloco = '';
  var nfrefFonte = cfg.nfrefChaves || data.nfrefChaves || cfg.nfs_referenciadas || data.nfs_referenciadas || '';
  var nfrefTexto = Array.isArray(nfrefFonte) ? nfrefFonte.join(',') : String(nfrefFonte || '');
  var nfrefLista = [];
  nfrefTexto.replace(/\d{44}/g, function (c) {
    if (nfrefLista.indexOf(c) === -1 && c !== accessKey) nfrefLista.push(c);
    return c;
  });
  if (nfrefLista.length) {
    var nfrefParts = [];
    for (var nr = 0; nr < nfrefLista.length && nr < 100; nr++) {
      nfrefParts.push('\n      <NFref><refNFe>' + nfrefLista[nr] + '</refNFe></NFref>');
    }
    nfrefBloco = nfrefParts.join('');
    console.log('[NFE-XML] NFref: ' + nfrefLista.length + ' NF-e(s) referenciada(s): ' +
      nfrefLista.slice(0, 2).join(', ') + (nfrefLista.length > 2 ? ' ...' : ''));
  }

  let xml = `<?xml version="1.0" encoding="UTF-8"?>
<NFe xmlns="${NFE_NS}">
  <infNFe versao="4.00" Id="NFe${accessKey}">
    <ide>
      <cUF>${cUF}</cUF>
      <cNF>${cNF}</cNF>
      <natOp>${esc(cfg.natOp || 'Venda de Mercadoria')}</natOp>
      <mod>55</mod>
      <serie>${serie}</serie>
      <nNF>${nNF}</nNF>
      <dhEmi>${dhEmi}</dhEmi>
      <dhSaiEnt>${dhEmi}</dhSaiEnt>
      <tpNF>${tpNF}</tpNF>
      <idDest>${idDest}</idDest>
      <cMunFG>${cMunFG}</cMunFG>${ibsCbsAtivo ? `
      <cMunFGIBS>${cMunFG}</cMunFGIBS>` : ''}
      <tpImp>1</tpImp>
      <tpEmis>${tpEmis}</tpEmis>
      <cDV>${cDV}</cDV>
      <tpAmb>${tpAmb}</tpAmb>
      <finNFe>${finNFe}</finNFe>
      <indFinal>${indFinal}</indFinal>
      <indPres>${indPres}</indPres>${indIntermed ? `
      <indIntermed>${indIntermed}</indIntermed>` : ''}
      <procEmi>0</procEmi>
      <verProc>${esc(verProc)}</verProc>${nfrefBloco}
    </ide>`;

  // === emit ===
  xml += `
    <emit>
      <CNPJ>${onlyNum(company.cnpj_cpf)}</CNPJ>
      <xNome>${esc(company.legal_name || company.xNome)}</xNome>
      <xFant>${esc(company.name || company.xFant || '')}</xFant>
${xmlEndereco(company, 'enderEmit')}
      <IE>${onlyNum(company.inscr_est || company.IE || '')}</IE>
      <CRT>${company.crt || '1'}</CRT>
    </emit>`;

  // === dest ===
  const docDest = onlyNum(partner.cnpj_cpf || '');
  const destTag = docDest.length === 14 ? 'CNPJ' : (docDest.length === 11 ? 'CPF' : '');
  const indIEDest = calcIndIEDest(partner);

  // 19/12/2026 — cStat 598 (SEFAZ): NF-e em homologacao (tpAmb=2) exige o xNome do
  // destinatario EXATAMENTE "NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR
  // FISCAL". O nome real do cliente sai na DANFE/infCpl, mas o XML precisa do texto
  // padrao — senao a SEFAZ rejeita com 598 (caso NF 75682, INBRAELL).
  const xNomeDest = (String(tpAmb) === '2')
    ? 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL'
    : (partner.xNome || partner.legal_name || '');
  console.log('[NFE-XML] [DEST] tpAmb=%s → xNome=%s', tpAmb, xNomeDest);

  xml += `
    <dest>
      ${destTag ? `<${destTag}>${docDest}</${destTag}>` : (() => { throw new Error('Documento do destinatario (CPF/CNPJ) vazio — cadastre o CPF/CNPJ no parceiro antes de emitir'); })()}
      <xNome>${esc(xNomeDest)}</xNome><!-- homologacao (tpAmb=2): texto padrao SEFAZ (cStat 598); producao: NOME DO CLIENTE do cadastro (res.partner.name) — demanda Marcus 30/10 -->
${xmlEndereco(partner, 'enderDest')}
      <indIEDest>${indIEDest}</indIEDest>${(() => { const ieNum = onlyNum(partner.inscr_est || ''); return (ieNum && ieNum.length >= 2 && ieNum !== 'ISENTO') ? `\n      <IE>${ieNum}</IE>` : ''; })()}${partner.email ? `
      <email>${esc(partner.email)}</email>` : ''}
    </dest>`;

  // === det (items) ===
  const ibsTot = { vBC: 0, vIBSUF: 0, vIBSMun: 0, vIBS: 0, vCBS: 0 };
  const _cbsResolvido = resolveCbsParams(cfg);
  const cbsSubstitui = !!(ibsCbsAtivo && _cbsResolvido.modo === 'ajl2027' && _cbsResolvido.pisCofinsSubstituidos);
  console.log('[NFE-XML] [CBS/IBS] modo=%s (solicitado=%s) | tpAmb=%s | pCBS=%s pIBSUF=%s pIBSMun=%s | vBC = vProd - vICMS%s | CST=%s cClassTrib=%s',
    _cbsResolvido.modo || 'padrao', _cbsResolvido.modoSolicitado || '-', _cbsResolvido.homolog ? '2-homologacao' : '1-producao',
    _cbsResolvido.pCBS, _cbsResolvido.pIBSUF, _cbsResolvido.pIBSMun,
    cbsSubstitui ? ' (ajl2027: PIS/COFINS CST 08 sem incidência)' : ' - vPIS - vCOFINS',
    String(cfg.cstIBSCBS || '000'), String(cfg.cClassTrib || '000001'));
  if (cbsSubstitui) {
    console.log('[NFE-XML] [CBS/IBS] PIS/COFINS como CST 08 (sem incidência — substituídos pela CBS) e totais 0,00 — grupo obrigatório em 2026 (rejeição 745 NF 75683)');
  }
  if (!ibsCbsAtivo) {
    console.log('[NFE-XML] [CBS/IBS] DESLIGADO (v1.2.110 — NF 75717): XML SEM grupos IBSCBS/IBSCBSTot/vNFTot e DANFE SEM bloco IBS/CBS — faturamento apenas com PIS/COFINS (trava v1.2.109: só NFE_TESTE_REFORMA=1 arma)');
  }
  // DIFAL (cStat 694): acumuladores dos totais vFCPUFDest/vICMSUFDest/vICMSUFRemet do ICMSTot
  let vFCPUFDest_total = 0, vICMSUFDest_total = 0, vICMSUFRemet_total = 0;
  lines.forEach((line, idx) => {
    const nItem = String(idx + 1);
    const vProdNum = round2(line.price_subtotal || (line.qty * line.price_unit));
    const vProd = num(vProdNum);
    // vProdTotal ja foi calculado no bloco de validacao acima
    const ibsItem = ibsCbsAtivo ? calcIbsCbsItem(line, vProdNum, cfg) : null;
    if (ibsItem) {
      ibsTot.vBC     += ibsItem.vBCNum;
      ibsTot.vIBSUF  += ibsItem.vIBSUFNum;
      ibsTot.vIBSMun += ibsItem.vIBSMunNum;
      ibsTot.vIBS    += ibsItem.vIBSNum;
      ibsTot.vCBS    += ibsItem.vCBSNum;
    }
    // DIFAL por item (interestadual + nao contribuinte)
    const difalItem = calcIcmsUfDestItem(line, company, partner, cfg, _indIEDestCalc);
    if (difalItem) {
      vFCPUFDest_total += difalItem.vFCPUFDest;
      vICMSUFDest_total += difalItem.vICMSUFDest;
      vICMSUFRemet_total += difalItem.vICMSUFRemet;
      console.log('[NFE-XML] [DIFAL] item %s: vBCUFDest=%s pICMSUFDest=%s pICMSInter=%s vICMSUFDest=%s vICMSUFRemet=%s',
        nItem, num(difalItem.vBCUFDest), num(difalItem.pICMSUFDest), num(difalItem.pICMSInter), num(difalItem.vICMSUFDest), num(difalItem.vICMSUFRemet));
    }

    xml += `
    <det nItem="${nItem}">
      <prod>
        <cProd>${esc(String(line.default_code || line.cProd || ''))}</cProd>
        <cEAN>${line.barcode || 'SEM GTIN'}</cEAN>
        <xProd>${esc(line.product_name || line.xProd || '')}</xProd>
        <NCM>${esc(String(line.ncm || line.NCM || ''))}</NCM>${line.cbenef ? `
        <cBenef>${esc(String(line.cbenef))}</cBenef>` : ''}
        <CFOP>${esc(String(line.cfop || '5102'))}</CFOP>
        <uCom>${esc(line.uom || 'UN')}</uCom>
        <qCom>${num3(line.qty)}</qCom>
        <vUnCom>${num4(line.price_unit)}</vUnCom>
        <vProd>${vProd}</vProd>
        <cEANTrib>SEM GTIN</cEANTrib>
        <uTrib>${esc(line.uom || 'UN')}</uTrib>
        <qTrib>${num3(line.qty)}</qTrib>
        <vUnTrib>${num4(line.price_unit)}</vUnTrib>
        <indTot>1</indTot>
      </prod>${xmlImpostoItem(line, company.crt || '1', ibsItem, difalItem, cbsSubstitui)}${ibsItem ? `
      <vItem>${vProd}</vItem>` : ''}
    </det>`;
  });

  // === total (somar impostos reais das linhas) ===
  // REGRA SEFAZ: cada item DEVE ser arredondado a 2 casas antes de somar.
  // O total deve ser a soma exata dos valores que aparecem no XML por item.
  // Se somarmos valores brutos e arredondarmos só o total, diverge (cStat 603/602).
  let vBC_total = 0, vICMS_total = 0, vPIS_total = 0, vCOFINS_total = 0, vIPI_total = 0;
  // AJL 24/11/2026 (v1.2.44): acumuladores de ST (vBCST/vICMSST por item)
  let vBCST_total = 0, vICMSST_total = 0;
  lines.forEach(line => {
    vBC_total += round2(parseFloat(line.vbc_icms || line.vbc || 0));
    vICMS_total += round2(parseFloat(line.vicms || 0));
    vBCST_total += round2(parseFloat(line.vbcst || 0));
    vICMSST_total += round2(parseFloat(line.vicmsst || 0));
    // Modo ajl2027: itens PIS/COFINS CST 08 (sem valores — CBS substitui) → totais 0,00
    // (ICMSTot exige as TAGS vPIS/vCOFINS; valor segue a soma dos itens = 0).
    vPIS_total += cbsSubstitui ? 0 : round2(parseFloat(line.vpis || 0));
    vCOFINS_total += cbsSubstitui ? 0 : round2(parseFloat(line.vcofins || 0));
    vIPI_total += round2(parseFloat(line.vipi || 0));
  });

  // vTotTrib: NT2024/004 com IBSCBS — a SEFAZ PR-v4_9_86 calcula como 0.00 quando nao ha
  // <vTrib> por item. Zeramos aqui para manter consistencia (0.00 = 0.00, sem cStat 685).
  var vTotTrib = 0;
  // (loop removido: vTrib por item nao e permitido no schema com IBSCBS)

  // REGRA: vNF = vProd + vIPI + vICMSST (AJL 24/11/2026, v1.2.44: ST soma no
  // valor da NF junto com o IPI — sem ST o acumulador vale 0 e nada muda)
  // IRPJ, CSLL, PIS, COFINS NAO somam no valor da NF.
  // Se usarmos amount_total do Odoo, ele inclui IRPJ/CSLL e infla o valor.
  // v1.2.105 (19/12/2026, Marcus: "o valor total da NF-e é pra ser 1.093,28 —
  // você entende que ao inserir os produtos o CBS será calculado já no valor
  // final da NF?"): NO MODO ajl2027 o vNF SOMA vCBS + vIBS por fora, como o
  // IPI — vNF = vProd + vIPI + vICMSST + vCBS + vIBS = 1.000 + 92,40 + 0,88 =
  // 1.093,28. A CBS/IBS são CALCULADOS DO PROPRIO ITEM na emissão (base =
  // vProd − vICMS, alíquotas 10,50%/0,05%/0,05%) e entram no total da NF —
  // nada manual. Histórico: v1.2.103 somou só vCBS (1.092,40) → rejeição 610
  // REAL ("vNF calculado: 1000.00" — em 2026 a autorizadora somava pelo modelo
  // vigente); v1.2.104 voltou a 1.000,00 e AUTORIZOU; Marcus pediu o total
  // completo de volta. Se a 610 voltar, o escape é NFE_VNF_REFORMA=off (vNF
  // 1.000,00, o único valor que a SEFAZ somou até aqui) e o total por fora
  // segue no vNFTot (1.093,28) e na DANFE. PRODUÇÃO (tpAmb=1, modo '') fica
  // intoca (vNF clássico).
  // 19/12/2026 (DECISÃO FINAL Marcus): a FORMA QUE A SEFAZ AUTORIZA é o DEFAULT —
  // vNF pelo modelo vigente (1.000,00) e o total da reforma por fora no vNFTot
  // (1.093,28 + DANFE TOTAL NFTOT). A soma de CBS+IBS no vNF (fórmula por fora da
  // NT 2025.002, 1.093,28 no vNF) virou OPT-IN: NFE_VNF_REFORMA=on — a autorizadora
  // de 2026 recusa com cStat 610 ("vNF calculado: 1000.00"), provado 8x hoje
  // (14:01/14:36/14:57/15:01/15:21×3 + as duas de 14:01-14:36 da 75685). No dia em
  // que a SEFAZ habilitar a fórmula nova, setar o env e reemitir. PRODUÇÃO
  // (tpAmb=1, modo '') fica intocada (vNF clássico).
  const _envVnf = String(process.env.NFE_VNF_REFORMA || '').toLowerCase();
  const somaVnfReforma = (cbsSubstitui && _envVnf === 'on') ? round2(ibsTot.vCBS + ibsTot.vIBS) : 0;
  const vNF = num(round2(vProdTotal + vIPI_total + vICMSST_total + somaVnfReforma));
  console.log('[NFE-XML] vNF calculado: vProd=' + num(vProdTotal) + ' + vIPI=' + num(vIPI_total) + ' + vICMSST=' + num(vICMSST_total) + (somaVnfReforma ? ' + vCBS=' + num(ibsTot.vCBS) + ' + vIBS=' + num(ibsTot.vIBS) + ' (CBS/IBS por fora, como IPI — NFE_VNF_REFORMA=on)' : ' (modelo vigente — forma que a SEFAZ autoriza em 2026)') + ' = ' + vNF + ' (amount_total original: ' + (order.amount_total || 'N/A') + ')');
  xml += `
    <total>
      <ICMSTot>
        <vBC>${num(vBC_total)}</vBC>
        <vICMS>${num(vICMS_total)}</vICMS>
        <vICMSDeson>0.00</vICMSDeson>
        <vFCPUFDest>${num(round2(vFCPUFDest_total))}</vFCPUFDest>
        <vICMSUFDest>${num(round2(vICMSUFDest_total))}</vICMSUFDest>
        <vICMSUFRemet>${num(round2(vICMSUFRemet_total))}</vICMSUFRemet>
        <vFCP>0.00</vFCP>
        <vBCST>${num(round2(vBCST_total))}</vBCST>
        <vST>${num(round2(vICMSST_total))}</vST>
        <vFCPST>0.00</vFCPST>
        <vFCPSTRet>0.00</vFCPSTRet>
        <vProd>${num(vProdTotal)}</vProd>
        <vFrete>0.00</vFrete>
        <vSeg>0.00</vSeg>
        <vDesc>0.00</vDesc>
        <vII>0.00</vII>
        <vIPI>${num(vIPI_total)}</vIPI>
        <vIPIDevol>0.00</vIPIDevol>
        <vPIS>${num(vPIS_total)}</vPIS>
        <vCOFINS>${num(vCOFINS_total)}</vCOFINS>
        <vOutro>0.00</vOutro>
        <vNF>${vNF}</vNF>
        <vTotTrib>${num(vTotTrib)}</vTotTrib>
      </ICMSTot>${ibsCbsAtivo ? `
      <IBSCBSTot>
        <vBCIBSCBS>${num(ibsTot.vBC)}</vBCIBSCBS>
        <gIBS>
          <gIBSUF><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSUF>${num(ibsTot.vIBSUF)}</vIBSUF></gIBSUF>
          <gIBSMun><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSMun>${num(ibsTot.vIBSMun)}</vIBSMun></gIBSMun>
          <vIBS>${num(ibsTot.vIBS)}</vIBS>
          <vCredPres>0.00</vCredPres>
          <vCredPresCondSus>0.00</vCredPresCondSus>
        </gIBS>
        <gCBS>
          <vDif>0.00</vDif>
          <vDevTrib>0.00</vDevTrib>
          <vCBS>${num(ibsTot.vCBS)}</vCBS>
          <vCredPres>0.00</vCredPres>
          <vCredPresCondSus>0.00</vCredPresCondSus>
        </gCBS>
      </IBSCBSTot>
      <vNFTot>${num(round2(parseFloat(vNF) + (somaVnfReforma ? 0 : ibsTot.vIBS + ibsTot.vCBS)))}</vNFTot>` : ''}
    </total>`;

  // === transp ===
  // AJL 23/10/2026 URGENTE (revert 845): a SEFAZ REJEITA com o erro 845
  // ("O grupo transportador nao pode ser preenchido para modalidade do frete
  // informada") quando <transporta> vem preenchida com modFrete 9 (sem
  // transporte). Voltamos ao comportamento anterior: SEM <transporta> por
  // padrao. A transportadora AJL continua cadastrada no Odoo (res.partner);
  // quando houver frete real, informar cfg.transporta e o grupo entra.
  const modFrete = String(cfg.modFrete || '9');
  const hasVolume = cfg.qVol != null && Number(cfg.qVol) > 0 && modFrete !== '9'; // 845: sem frete = sem volumes
  // Peso total: soma peso_unitario * quantidade de cada linha
  var pesoBrutoTotal = 0;
  var pesoLiqTotal = 0;
  if (lines && lines.length > 0) {
    lines.forEach(function(line) {
      var pesoUnit = parseFloat(line.peso_unitario || 0);
      var qty = parseFloat(line.qty || 1);
      if (pesoUnit > 0) {
        pesoBrutoTotal += round2(pesoUnit * qty);
        pesoLiqTotal += round2(pesoUnit * qty);
      }
    });
  }
  // Se veio peso total do emit, usar
  if (order.peso_bruto && order.peso_bruto > 0) pesoBrutoTotal = order.peso_bruto;
  if (order.peso_liquido && order.peso_liquido > 0) pesoLiqTotal = order.peso_liquido;
  
  // Transportadora: entra SOMENTE com frete real (modFrete != 9 — regra SEFAZ 845)
  // AJL 27/10/2026: cpf de transportadora pessoa fisica; xEnder/xMun/UF OMITIDOS
  // quando vazios (tags opcionais — nada inventado); textos com teto 60 do XSD.
  var tpCfg = (cfg.transporta && typeof cfg.transporta === 'object') ? cfg.transporta : null;
  if (modFrete === '9') tpCfg = null; // DEFESA 845: modFrete 9 NUNCA leva transporta/veicTransp/vol
  var tpBloco = '';
  if (tpCfg && String(tpCfg.xNome || '').trim()) {
    var tpCnpj = onlyNum(tpCfg.cnpj || '');
    var tpDocTag = tpCnpj.length === 14 ? 'CNPJ' : (tpCnpj.length === 11 ? 'CPF' : '');
    var tpIe = onlyNum(tpCfg.ie || '');
    var tpEndTxt = saneiaTextoNFe(String(tpCfg.xEnder || ''), 60);
    var tpMunTxt = saneiaTextoNFe(String(tpCfg.xMun || ''), 60);
    var tpUfTxt = String(tpCfg.UF || '').trim().toUpperCase();
    tpBloco = `
      <transporta>
        ${tpDocTag ? `<${tpDocTag}>${tpCnpj}</${tpDocTag}>
        ` : ''}<xNome>${esc(saneiaTextoNFe(String(tpCfg.xNome), 60))}</xNome>${tpIe ? `
        <IE>${tpIe}</IE>` : ''}${tpEndTxt ? `
        <xEnder>${esc(tpEndTxt)}</xEnder>` : ''}${tpMunTxt ? `
        <xMun>${esc(tpMunTxt)}</xMun>` : ''}${tpUfTxt ? `
        <UF>${esc(tpUfTxt)}</UF>` : ''}
      </transporta>`;
    console.log('[NFE-XML] transporta: ' + tpCfg.xNome + ' (' + (tpDocTag ? tpDocTag + ' ' + tpCnpj : 'sem documento') + ') modFrete=' + modFrete);
  } else {
    console.log('[NFE-XML] transporta: OMITIDA (fatura sem transportadora/modFrete 9 — evita rejeicao 845) modFrete=' + modFrete);
  }
  // veicTransp (AJL 27/10/2026): placa do veiculo. ORDEM DO XSD (pl10v130):
  // transp = modFrete, transporta, retTransp, veicTransp, reboque, vagao, balsa, vol
  // — transporta vem ANTES de veicTransp (validado contra o schema oficial).
  var veicCfg = (cfg.veicTransp && typeof cfg.veicTransp === 'object') ? cfg.veicTransp : null;
  var veicBloco = '';
  if (veicCfg && String(veicCfg.placa || '').trim() && modFrete !== '9') {
    var vPlaca = String(veicCfg.placa).trim().toUpperCase();
    var vUfTxt = String(veicCfg.UF || '').trim().toUpperCase();
    veicBloco = `
      <veicTransp>
        <placa>${esc(vPlaca)}</placa>${vUfTxt ? `
        <UF>${esc(vUfTxt)}</UF>` : ''}
      </veicTransp>`;
    console.log('[NFE-XML] veicTransp placa=' + vPlaca + (vUfTxt ? ' UF=' + vUfTxt : ''));
  }
  xml += `
    <transp>
      <modFrete>${modFrete}</modFrete>${tpBloco}${veicBloco}${hasVolume ? `
      <vol>
        <qVol>${Math.trunc(Number(cfg.qVol))}</qVol>${cfg.espVol ? `
        <esp>${esc(saneiaTextoNFe(String(cfg.espVol), 60))}</esp>` : ''}${pesoBrutoTotal > 0 ? `
        <pesoL>${num3(pesoLiqTotal)}</pesoL>
        <pesoB>${num3(pesoBrutoTotal)}</pesoB>` : ''}
      </vol>` : ''}
    </transp>`;

  // === cobr (duplicatas) ===
  // A prazo (boleto): parcelas vindas da fatura/forma de pagamento (venc+valor)
  var dupAuto = data.duplicatas || [];
  var dupList = dup.length > 0 ? dup : dupAuto;
  if (dupList.length > 0) {
    // vOrig/vLiq = soma das duplicatas (bater com vPag/vNF)
    var vDupSoma = 0;
    for (var di = 0; di < dupList.length; di++) vDupSoma += round2(parseFloat(dupList[di].vDup || 0));
    var vFat = vDupSoma > 0 ? round2(vDupSoma) : round2(parseFloat(vNF));
    xml += `
    <cobr>
      <fat>
        <nFat>${esc(String(order.name || nNF))}</nFat>
        <vOrig>${num(vFat)}</vOrig>
        <vDesc>0.00</vDesc>
        <vLiq>${num(vFat)}</vLiq>
      </fat>`;
    dupList.forEach((d, i) => {
      xml += `
      <dup>
        <nDup>${String(i + 1).padStart(3, '0')}</nDup>
        <dVenc>${d.dVenc || ''}</dVenc>
        <vDup>${num(d.vDup)}</vDup>
      </dup>`;
    });
    xml += `\n    </cobr>`;
  }

  // === pag ===
  if (pag.length > 0) {
    xml += `\n    <pag>`;
    pag.forEach(p => {
      xml += `
      <detPag>${p.indPag ? `\n        <indPag>${p.indPag}</indPag>` : ''}
        <tPag>${p.tPag || '15'}</tPag>
        <vPag>${num(p.vPag)}</vPag>
      </detPag>`;
    });
    xml += `\n    </pag>`;
  }

  // === infAdic ===
  // FORMA DE PAGAMENTO: sempre do campo correto da fatura
  // (x_studio_forma_de_pagamento), com dados de boleto (parcelas, vencimentos
  // e valores) ou PIX. Impostos (ICMS/Difal) NAO somam no total — só texto.
  var infCplText = stripHtml(order.note || order.infCpl || '');
  var formaLabel = String(order.forma_pagamento_label || order.forma_pagamento || '').trim();
  // AJL 23/10/2026 (demanda Acréscimo): valor rateado nos itens aparece no
  // rodapé da NF para o cliente conferir o total
  var acrescVal = parseFloat(order.acrescimo_valor || 0);
  if (acrescVal > 0) {
    infCplText = 'Acréscimo: R$ ' + num(acrescVal.toFixed(2)) + '. ' + infCplText;
  }
  // AJL 23/10/2026 (demanda desconto na NF): desconto embutido nos itens
  // aparece no rodapé da NF para o cliente conferir o total
  var descVal = parseFloat(order.desconto_valor || 0);
  if (descVal > 0) {
    infCplText = 'Desconto: R$ ' + num(descVal.toFixed(2)) + '. ' + infCplText;
  }
  // Incluir alíquota ICMS quando houver
  // AJL 04/11 (noite): quando a fatura traz infCpl proprio (transferencia — padrao
  // do modelo SIEG SC 422609...562740), NAO prefixar com 'ICMS x%' (o modelo nao tem).
  if (order.icms_aliquota && !order.infCpl && infCplText.indexOf('ICMS') === -1) {
    // FIX (24/11/2026, NF 74330): icms_aliquota do emit pode vir como
    // 'ICMS informado manualmente: 12%' (ja com ICMS e %) — a montagem antiga
    // ('ICMS ' + val + '%') produzia 'ICMS ICMS informado manualmente: 12%%'.
    var iaTxt = String(order.icms_aliquota).trim();
    if (iaTxt.indexOf('ICMS') !== 0) iaTxt = 'ICMS ' + iaTxt;
    if (iaTxt.indexOf('%') === -1) iaTxt += '%';
    infCplText = iaTxt + '. ' + infCplText;
  }
  // AJL 24/11/2026 (demanda usuario — NF OURO PRETO 74330): quando a NF tem ICMS
  // ST (CST 10), o cabecalho do DANFE mostra so BC ST e ST a pagar — MVA, aliquota
  // ST e o ST bruto (BCST x aliq) ficavam invisiveis e o cliente nao via o calculo
  // ("tem que aparecer TUDO"). Escreve a memoria de calculo completa no infCpl,
  // igual a tabela do fornecedor (aparece no DANFE, no XML e no portal SEFAZ).
  var stTem = false;
  var stBCST = 0, stVicmsST = 0, stVicmsProprio = 0, stVProd = 0;
  var stMva = 0, stAliqST = 0, stAliqProprio = 0;
  (Array.isArray(lines) ? lines : []).forEach(function (l) {
    if (l && String(l.cst_icms) === '10' && (parseFloat(l.vbcst) || 0) > 0) {
      stTem = true;
      stBCST += parseFloat(l.vbcst) || 0;
      stVicmsST += parseFloat(l.vicmsst) || 0;
      stVicmsProprio += parseFloat(l.vicms) || 0;
      stVProd += round2(l.price_subtotal || (l.qty * l.price_unit) || 0);
      stMva = parseFloat(l.pmvast) || 0;
      stAliqST = parseFloat(l.picmsst) || 0;
      stAliqProprio = parseFloat(l.picms) || 0;
    }
  });
  if (stTem) {
    var pctBr = function (n) { return (n || 0).toFixed(2).replace('.', ',') + '%'; };
    var stBruto = round2(stBCST * stAliqST / 100);
    infCplText = 'Memoria de calculo ICMS ST: valor do produto R$ ' + num(stVProd.toFixed(2)) +
      ' | Aliq. ICMS proprio ' + pctBr(stAliqProprio) + ' = ICMS proprio R$ ' + num(stVicmsProprio.toFixed(2)) +
      ' | BC ST (MVA ' + pctBr(stMva) + ') R$ ' + num(stBCST.toFixed(2)) +
      ' x Aliq. ICMS ST ' + pctBr(stAliqST) + ' = ICMS ST R$ ' + num(stBruto.toFixed(2)) +
      ' menos proprio = ICMS ST a pagar R$ ' + num(stVicmsST.toFixed(2)) +
      ' | Valor total da NF R$ ' + num((stVProd + stVicmsST).toFixed(2)) + '. ' + infCplText;
  }
  // Incluir numero do pedido de venda (sale order origin)
  if (order.sale_order_number && infCplText.indexOf('Pedido') === -1) {
    infCplText = 'Pedido: ' + order.sale_order_number + '. ' + infCplText;
  }
  // AJL (demanda 8): observacao livre da fatura (x_studio_obs_nfe) — inclui a
  // informacao de Entrada + Parcelamento preenchida no Odoo na observacoes da NF.
  var obsNfeTxt = stripHtml(order.obs_nfe || '');
  if (obsNfeTxt && infCplText.indexOf(obsNfeTxt.substring(0, 40)) === -1) {
    infCplText = infCplText ? infCplText + '. ' + obsNfeTxt : obsNfeTxt;
  }
  // Pagamento: boleto com parcelas/vencimentos/valores, PIX, ou a vista
  // AJL 04/11/2026 — REMESSA ARMAZENAGEM (CFOP 5905/6905, modelo SIEG cStat 100):
  // detPag sai tPag 90 / vPag 0.00 e o infCpl NAO recebe texto de pagamento
  // (nem 'Pagamento a vista' default — remessa nao tem cobranca).
  var semPagamento = pag.length > 0 && String(pag[0].tPag) === '90';
  if (!semPagamento) {
  if (order.boleto_detalhes && order.boleto_detalhes.length > 0) {
    var boletoParts = [];
    for (var bi = 0; bi < order.boleto_detalhes.length; bi++) {
      var bd = order.boleto_detalhes[bi];
      var part = 'Boleto ' + (bd.parcela || ((bi + 1) + '/' + order.boleto_detalhes.length));
      if (bd.valor) part += ': R$ ' + num(bd.valor);
      // AJL 23/10/2026 (demanda Formato Vencimento): rodapé da NF em DD/MM/AAAA
      if (bd.vencimento) part += ' Venc: ' + fmtDataBR(bd.vencimento);
      if (bd.nosso_numero) part += ' NN: ' + bd.nosso_numero;
      if (bd.linha_digitavel) part += ' Linha: ' + bd.linha_digitavel;
      boletoParts.push(part);
    }
    infCplText = boletoParts.join(' | ') + '. ' + infCplText;
    if (formaLabel && infCplText.indexOf(formaLabel) === -1 && formaLabel.indexOf('Boleto') === -1 && formaLabel.toUpperCase().indexOf('BOLETO') === -1) {
      infCplText = 'Forma de pagamento: ' + formaLabel + '. ' + infCplText;
    }
  } else if (formaLabel) {
    infCplText = formaLabel + '. ' + infCplText;
  } else if (order.boleto_info && infCplText.indexOf('Boleto') === -1) {
    // Fallback: boleto info simples (NN, LD, CB)
    infCplText = order.boleto_info + ' ' + infCplText;
  } else if (infCplText.indexOf('Pagamento') === -1 && infCplText.indexOf('pagamento') === -1) {
    // Sem informacao de pagamento = pagamento a vista
    infCplText = 'Pagamento a vista. ' + infCplText;
  }
  }
  if (infCplText) {
    // PADRÃO AJL 23/10/2026 (nfe-texto.js): saneia zero-width (WhatsApp),
    // controles/quebras, chars fora do Latin-1 e pontas — com teto de 2000
    // SEM terminar em espaço/separador (evita rejeição 225 cvc-pattern-valid)
    infCplText = saneiaTextoNFe(infCplText, 2000);
    xml += `\n    <infAdic>
      <infCpl>${esc(infCplText)}</infCpl>
    </infAdic>`;
  }

  // === infRespTec (obrigatorio na NF-e 4.00 desde a NT 2018.005) ===
  // O CNPJ informado DEVE estar cadastrado na SEFAZ como responsavel tecnico do emitente.
  var respCnpj  = onlyNum(cfg.respTecCnpj    || process.env.NFE_RESP_TEC_CNPJ    || '');
  var respNome  = cfg.respTecContato          || process.env.NFE_RESP_TEC_CONTATO  || '';
  var respEmail = cfg.respTecEmail            || process.env.NFE_RESP_TEC_EMAIL    || '';
  var respFone  = onlyNum(cfg.respTecFone     || process.env.NFE_RESP_TEC_FONE     || '');
  // idCSRT/hashCSRT: opcionais. Se NFE_RESP_TEC_TOKEN_CSRT estiver definido,
  // o hash é calculado dinamicamente: base64(sha1(chave44 + token_csrt))
  var respIdCSRT = cfg.respTecIdCSRT || process.env.NFE_RESP_TEC_ID_CSRT || '';
  var respTokenCSRT = process.env.NFE_RESP_TEC_TOKEN_CSRT || '';
  var respHashCSRT = '';
  if (respIdCSRT && respTokenCSRT) {
    var crypto = require('crypto');
    // chave de 44 digitos sem o digito verificador prefixo 'NFe'
    var chave44 = String(accessKey).replace(/\D/g, '').slice(0, 44);
    respHashCSRT = crypto.createHash('sha1').update(chave44 + respTokenCSRT).digest('base64');
  }
  if (respCnpj && respNome && respEmail && respFone) {
    console.log('[NFE-XML] infRespTec CNPJ=' + respCnpj + ' contato=' + respNome + (respIdCSRT ? ' idCSRT=' + respIdCSRT : ' (sem CSRT)'));
    xml += '\n    <infRespTec>'
      + '\n      <CNPJ>' + respCnpj + '</CNPJ>'
      + '\n      <xContato>' + esc(respNome) + '</xContato>'
      + '\n      <email>' + esc(respEmail) + '</email>'
      + '\n      <fone>' + respFone + '</fone>'
      + (respIdCSRT && respHashCSRT ? '\n      <idCSRT>'   + respIdCSRT   + '</idCSRT>'   : '')
      + (respIdCSRT && respHashCSRT ? '\n      <hashCSRT>' + respHashCSRT + '</hashCSRT>' : '')
      + '\n    </infRespTec>';
  } else {
    console.error('[NFE-XML] *** infRespTec ausente — configure NFE_RESP_TEC_CNPJ, NFE_RESP_TEC_CONTATO, NFE_RESP_TEC_EMAIL e NFE_RESP_TEC_FONE ***');
  }

  xml += `\n  </infNFe>\n</NFe>`;
  return xml;
}

// === Helper functions ===

/**
 * AJL 23/10/2026 (demanda Formato Vencimento): datas do rodapé da NF
 * (infCpl) em DD/MM/AAAA — a fatura do Odoo entrega "2026-11-30" ou ISO
 * completo; o dVenc da duplicata segue ISO (schema), só o TEXTO muda.
 */
function fmtDataBR(s) {
  var str = String(s || '');
  var m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[3] + '/' + m[2] + '/' + m[1];
  return str;
}

function stripHtml(s) {
  if (!s) return '';
  return String(s).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').trim();
}

function esc(s) {
  if (!s) return '';
  // PADRÃO: qualquer TString do XML passa pelo saneamento (nfe-texto.js)
  // ANTES de escapar — cobre xNome, xLgr, xProd, infCpl, obs... de uma vez.
  return saneiaTextoNFe(String(s))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function num(v, decimals) {
  if (v === null || v === undefined) return '0.00';
  const n = parseFloat(String(v).replace(',', '.'));
  if (isNaN(n)) return decimals === 3 ? '0.000' : '0.00';
  return n.toFixed(decimals || 2);
}

function num4(v) {
  const n = parseFloat(String(v == null ? 0 : v).replace(',', '.'));
  return (isNaN(n) ? 0 : n).toFixed(4);
}

function num3(v) {
  return num(v, 3);
}

function onlyNum(s) {
  return String(s || '').replace(/\D/g, '');
}

function cepFmt(s) {
  return onlyNum(s);
}

function foneFmt(s) {
  return onlyNum(s);
}

function randomCnf() {
  return String(Math.floor(10000000 + Math.random() * 90000000));
}

function formatDh(iso) {
  // 2026-07-29T07:56:51-03:00
  if (!iso) {
    const now = new Date();
    const offset = -now.getTimezoneOffset();
    const offH = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
    const offM = String(Math.abs(offset) % 60).padStart(2, '0');
    const sign = offset >= 0 ? '+' : '-';
    return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}T${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}${sign}${offH}:${offM}`;
  }
  var str = String(iso).trim();

  // Odoo (XML-RPC) devolve "YYYY-MM-DD HH:MM:SS" em UTC, sem 'T' e sem offset.
  // Converter para horario de Brasilia (-03:00) no formato exigido pelo XSD.
  var mOdoo = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (mOdoo) {
    var utc = Date.UTC(+mOdoo[1], +mOdoo[2] - 1, +mOdoo[3], +mOdoo[4], +mOdoo[5], +(mOdoo[6] || 0));
    var d = new Date(utc - 3 * 3600 * 1000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
           'T' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()) + '-03:00';
  }

  // Ja veio com data + hora + offset (ISO completo)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(str)) {
    var dIso = new Date(str);
    if (!isNaN(dIso.getTime())) {
      var b = new Date(dIso.getTime() - 3 * 3600 * 1000);
      return b.getUTCFullYear() + '-' + pad2(b.getUTCMonth() + 1) + '-' + pad2(b.getUTCDate()) +
             'T' + pad2(b.getUTCHours()) + ':' + pad2(b.getUTCMinutes()) + ':' + pad2(b.getUTCSeconds()) + '-03:00';
    }
  }

  // Apenas data "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str + 'T00:00:00-03:00';

  // Fallback: nao arriscar um valor invalido no XML — usar agora
  console.warn('[NFE-XML] dhEmi em formato desconhecido ("' + str + '"), usando data/hora atual');
  return formatDh(null);
}

function pad2(n) { return String(n).padStart(2, '0'); }

function calcIdDest(ufEmit, ufDest) {
  if (!ufEmit || !ufDest) return '1';
 if (ufEmit === ufDest) return '1'; // mesma UF
 if (ufDest === 'EX') return '3'; // exterior
 return '2'; // fora UF
}

function calcIndIEDest(partner) {
  const ie = partner.inscr_est || '';
  const ieNum = onlyNum(ie);
  const uf = partner.state || partner.UF || '';
  const docDest = onlyNum(partner.cnpj_cpf || '');
  // IE preenchida com valor numerico valido -> contribuinte ICMS
  if (ie && ieNum !== '' && ieNum !== 'ISENTO' && ieNum.length >= 2) return '1';
  // CNPJ sem IE numerica:
  //   indIEDest=2 (Isento/nao contribuinte ICMS) — NAO enviar tag <IE>
  //   O XSD TIeDestNaoIsento so aceita [0-9]{2,14}, literal ISENTO e REJEITADO (cStat 225)
  //   SEFAZ-PR aceita indIEDest=2 sem tag <IE> (validado em producao 17/09/2026)
  if (docDest.length === 14) return '2'; // isento/nao contribuinte ICMS
  // CPF sem IE: nao contribuinte
  return '9';
}

function logField(fieldName, value, isError) {
  var displayVal = value === undefined || value === null ? '(undefined)' : JSON.stringify(value);
  if (isError) {
    console.error('[NFE-XML]   ' + fieldName + ': ' + displayVal + ' *** VAZIO/INVALIDO ***');
  } else {
    console.log('[NFE-XML]   ' + fieldName + ': ' + displayVal);
  }
}

/**
 * Calcula a chave de acesso da NF-e (44 digitos) com DV.
 * Formato: cUF(2) + AAMM(4) + CNPJ(14) + mod(2) + serie(3) + nNF(9) + tpEmis(1) + cNF(8) + cDV(1) = 44
 */
function calcAccessKey(cUF, dhEmi, cnpj, mod, serie, nNF, tpEmis, cNF) {
  var aamm = dhEmi.slice(2, 4) + dhEmi.slice(5, 7);
  var key =
    String(cUF).padStart(2, '0') +
    aamm +
    onlyNum(cnpj).padStart(14, '0') +
    String(mod).padStart(2, '0') +
    String(serie).padStart(3, '0') +
    String(nNF).padStart(9, '0') +
    String(tpEmis) +
    String(cNF).padStart(8, '0');
  // DV = modulo 11 dos 43 digitos, pesos 2-9 ciclicos do DIREITA para ESQUERDA
  // Para iterar da esquerda, o peso do digito i (0=esquerda, 42=direita) e:
  //   pesos_ciclicos[(42 - i) % 8]
  var cycle = [2,3,4,5,6,7,8,9];
  var sum = 0;
  for (var i = 0; i < 43; i++) {
    sum += parseInt(key[i]) * cycle[(42 - i) % 8];
  }
  var remainder = sum % 11;
  var cDV = 11 - remainder;
  if (cDV === 10 || cDV === 11) cDV = 0;
  return key + String(cDV);
}

module.exports = { gerarXmlNFe, xmlImpostoItem, calcIbsCbsItem, resolveCbsParams };
