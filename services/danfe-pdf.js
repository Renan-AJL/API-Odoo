/**
 * services/danfe-pdf.js — Geracao local do DANFE (PDF) a partir do nfeProc
 * ========================================================================
 * Sem dependencia da SIEG: usa pdfkit + bwip-js (codigo de barras Code128C
 * da chave de acesso). Layout retrato A4 no padrao do DANFE simplificado:
 * canhoto, identificacao, emitente/destinatario, impostos, itens e dados
 * adicionais.
 *
 * v2.0 — Inclui IPI, Numero do Pedido, Boleto (cod barras / linha digitavel)
 * v2.1 — VALOR TOTAL DA NOTA junto ao canhoto (demanda 29/10): aparece em
 *        DESTAQUE no canhoto (caixa esquerda, ao lado da assinatura) e na
 *        caixa do numero da NF — quem assina/recebe ve o valor ali em cima.
 * v2.2 — FIX URGENTE (demanda 06/11, NF 73630): cabecalho da coluna IPI estava
 *        com typo 'PIPI%' e os rotulos longos ('CST IPI', 'ALQ ICMS') nao
 *        cabiam nas colunas — o pdfkit quebrava o rotulo em 2 linhas e a
 *        2a linha ('IPI', '%') vazava para DENTRO da linha do produto (o
 *        usuario via 'PIPI' e um 'IPI' solto na linha do item). Correcoes:
 *        1) typo corrigido ('IPI %'); 2) larguras recalculadas p/ NCM, UN,
 *        BC ICMS e outros valores NAO quebrarem linha; 3) truncamento MANUAL
 *        de rotulo/valor (pdfkit ignora lineBreak:false com width); 4) valor
 *        das celulas verticalmente centrado na linha (ficava 'grudado' no
 *        topo quando a descricao quebrava em 2-3 linhas).
 */
var PDFDocument = require('pdfkit');
var bwipjs = require('bwip-js');
var { logoPathFor } = require('./nfe-cert');

function tag(xml, name) {
  var m = String(xml || '').match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i'));
  return m ? m[1].trim() : '';
}
function tagIn(xml, path) {
  var cur = xml;
  var parts = path.split('.');
  for (var i = 0; i < parts.length; i++) cur = tag(cur, parts[i]);
  return cur;
}
function bloco(xml, name) {
  var m = String(xml || '').match(new RegExp('<' + name + '[\\s>][\\s\\S]*?<\\/' + name + '>', 'i'));
  return m ? m[0] : '';
}
// 19/12/2026 — casamento EXATO de tag (tag() aceita prefixos: <vIBS> casava <vIBSUF>).
// Necessário para o IBSCBSTot (NT 2025.002): vIBS/vCBS/vNFTot convivem com vIBSUF,
// vIBSMun, vDif, vDevTrib nos grupos aninhados gIBS/gIBSUF/gIBSMun/gCBS.
function tagExato(xml, name) {
  var m = String(xml || '').match(new RegExp('<' + name + '>([^<]*)</' + name + '>', 'i'));
  return m ? m[1].trim() : '';
}
function blocos(xml, name) {
  var re = new RegExp('<' + name + '[\\s>][\\s\\S]*?<\\/' + name + '>', 'gi');
  return String(xml || '').match(re) || [];
}
function moeda(v) {
  var n = parseFloat(v || 0) || 0;
  return n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function qtd(v) {
  var n = parseFloat(v || 0) || 0;
  return n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}
function cnpjFmt(v) {
  var s = String(v || '').replace(/\D/g, '');
  if (s.length === 14) return s.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (s.length === 11) return s.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return s;
}
function chaveFmt(c) {
  return String(c || '').replace(/(\d{4})(?=\d)/g, '$1 ').trim();
}
function dataFmt(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(0, 10);
  // FIX (URGENTE, demanda usuario): renderizar SEMPRE na hora do Brasil (UTC-3).
  // O servidor (Render) roda em UTC — usar getHours() mostrava a hora 3h à frente
  // no DANFE (emissao, saida, protocolo e rodape).
  var br = new Date(d.getTime() - 3 * 3600 * 1000);
  var p = function (n) { return String(n).padStart(2, '0'); };
  return p(br.getUTCDate()) + '/' + p(br.getUTCMonth() + 1) + '/' + br.getUTCFullYear() + ' ' + p(br.getUTCHours()) + ':' + p(br.getUTCMinutes());
}

var fs = require('fs');

async function barcode(chave) {
  return bwipjs.toBuffer({
    bcid: 'code128',
    text: String(chave),
    scale: 3,
    height: 12,
    includetext: false,
    paddingwidth: 0,
    paddingheight: 0,
  });
}

/**
 * Gera o PDF do DANFE.
 * @param {string} nfeProcXml XML autorizado (nfeProc) ou NFe + protNFe
 * @param {Object} [opts] Opcoes adicionais
 * @param {string} [opts.saleOrderNumber] Numero do pedido de venda (ex: S00042)
 * @param {Array} [opts.boletoData] Dados do boleto [{nosso_numero, linha_digitavel, codigo_barras}]
 * @returns {Promise<Buffer>}
 */
async function gerarDanfePdf(nfeProcXml, opts) {
  opts = opts || {};
  var xml = String(nfeProcXml || '');
  var infNFe = bloco(xml, 'infNFe');
  if (!infNFe) throw new Error('XML sem <infNFe> — nao eh possivel gerar o DANFE.');

  var ide = bloco(infNFe, 'ide');
  var emit = bloco(infNFe, 'emit');
  var dest = bloco(infNFe, 'dest');
  var total = bloco(infNFe, 'ICMSTot');
  var transp = bloco(infNFe, 'transp');
  var infAdic = bloco(infNFe, 'infAdic');
  var prot = bloco(xml, 'infProt');

  var chave = (infNFe.match(/Id="NFe(\d{44})"/) || [])[1] || tag(prot, 'chNFe');
  var tpAmb = tag(ide, 'tpAmb');
  var homolog = tpAmb === '2';

  var doc = new PDFDocument({ size: 'A4', margin: 24 });
  var chunks = [];
  doc.on('data', function (c) { chunks.push(c); });
  var done = new Promise(function (resolve) { doc.on('end', function () { resolve(Buffer.concat(chunks)); }); });

  var L = doc.page.margins.left;
  var W = doc.page.width - doc.page.margins.left - doc.page.margins.right;

  function box(x, y, w, h) { doc.lineWidth(0.6).rect(x, y, w, h).stroke(); }
  function label(x, y, t) { doc.fontSize(5.5).font('Helvetica').fillColor('#444').text(t, x + 3, y + 2, { width: 200 }); doc.fillColor('#000'); }
  function value(x, y, w, t, size, bold) {
    doc.fontSize(size || 8).font(bold ? 'Helvetica-Bold' : 'Helvetica')
      .text(String(t == null ? '' : t), x + 3, y + 9, { width: w - 6, ellipsis: true, lineBreak: false });
  }
  function campo(x, y, w, h, lab, val, size, bold) { box(x, y, w, h); label(x, y, lab); value(x, y, w, val, size, bold); }

  var y = doc.page.margins.top;

  // Marca d'agua de homologacao
  if (homolog) {
    doc.save().rotate(-40, { origin: [300, 400] }).fontSize(38).fillColor('#e5e5e5')
      .text('SEM VALOR FISCAL - HOMOLOGACAO', 20, 380).restore().fillColor('#000');
  }

  // --- Canhoto ---
  // URGENTE (demanda 23/10): canhoto MAIOR (40 -> 58) com area de assinatura mais
  // folgada e NOME DO CLIENTE (destinatario da NF) SEMPRE visivel no canhoto,
  // em destaque e tambem na caixa do numero — identificacao ao separar o picote.
  // Truncamento MANUAL (pdfkit 0.15 ignora lineBreak:false em texto longo):
  // area esquerda (bold 7.5, ~427pt) max 2 linhas; caixa direita (5.5, 100pt) 1 linha.
  var CANHOTO_H = 58;
  var destNomeCanhoto = tag(dest, 'xNome') || '-';
  var truncar = function (s, max) { s = String(s || ''); return s.length > max ? s.slice(0, max - 3).trimEnd() + '...' : s; };
  var destNomeLongo = truncar(destNomeCanhoto, 172);   // max 2 linhas na area esquerda
  var destNomeCurto = truncar(destNomeCanhoto, 26);    // 1 linha na caixa do numero (~26 x 3.3pt = 86pt < 100pt)
  box(L, y, W - 110, CANHOTO_H);
  doc.fontSize(5.5).font('Helvetica')
    .text('RECEBEMOS DE ' + tag(emit, 'xNome') + ' OS PRODUTOS CONSTANTES DA NOTA FISCAL INDICADA AO LADO', L + 3, y + 3, { width: W - 120, ellipsis: true, lineBreak: false });
  // Nome do cliente (destinatario) em destaque no canhoto
  doc.fontSize(7.5).font('Helvetica-Bold')
    .text('CLIENTE: ' + destNomeLongo, L + 3, y + 14, { width: W - 120 });
  // VALOR TOTAL DA NOTA em destaque no canhoto (demanda 29/10) — a direita da
  // linha dos rotulos, acima da linha da assinatura: quem assina ve o valor.
  var vNFCanhoto = 'R$ ' + moeda(tag(total, 'vNF'));
  doc.fontSize(7).font('Helvetica-Bold')
    .text('VALOR TOTAL: ' + vNFCanhoto, L + 245, y + 35, { width: W - 368, align: 'right', lineBreak: false });
  // Labels de data/assinatura + linhas-guia para preenchimento
  doc.fontSize(5.5).font('Helvetica');
  doc.text('DATA DE RECEBIMENTO', L + 3, y + 34);
  doc.text('IDENTIFICACAO E ASSINATURA DO RECEBEDOR', L + 130, y + 34);
  doc.lineWidth(0.4)
    .moveTo(L + 3, y + 48).lineTo(L + 120, y + 48)
    .moveTo(L + 128, y + 48).lineTo(L + W - 116, y + 48)
    .stroke();
  // Caixa lateral: numero da NF + nome do cliente (identifica o picote mesmo separado)
  box(L + W - 110, y, 110, CANHOTO_H);
  doc.fontSize(7).font('Helvetica-Bold')
    .text('NF-e  N. ' + tag(ide, 'nNF') + '\nSERIE ' + tag(ide, 'serie'), L + W - 105, y + 12);
  doc.fontSize(5.5).font('Helvetica')
    .text(destNomeCurto, L + W - 105, y + 36, { width: 100 });
  // VALOR TOTAL na caixa do numero (demanda 29/10) — identifica o valor mesmo
  // depois do picote, junto ao numero/cliente.
  doc.fontSize(5).font('Helvetica')
    .text('VALOR TOTAL', L + W - 105, y + 44);
  doc.fontSize(7).font('Helvetica-Bold')
    .text(vNFCanhoto, L + W - 105, y + 49, { width: 100, lineBreak: false, ellipsis: true });
  y += CANHOTO_H + 2;
  // Linha de corte (picotado) entre canhoto e DANFE
  doc.save().lineWidth(0.5).dash(2, { space: 2 })
    .moveTo(L, y).lineTo(L + W, y).stroke()
    .undash().restore();
  y += 4;

  // --- Cabecalho: emitente + chave ---
  // AJL 04/11/2026 (demanda Transferência): LOGO do emitente (upload no painel
  // /api/v1/nfe/painel por aba) aparece no cabecalho do DANFE, ao lado da
  // razao social. Sem logo = layout identico ao anterior.
  var hHead = 78;
  box(L, y, W, hHead);
  var logoPng = null;
  try {
    var logoFile = logoPathFor(tag(emit, 'CNPJ'));
    if (logoFile) logoPng = fs.readFileSync(logoFile);
  } catch (eLogo) { console.warn('[DANFE] logo nao carregado: ' + eLogo.message); }
  var headTextX = L + 6, headTextW = 202;
  if (logoPng) {
    // logo cabendo em 76x32 — desloca o bloco de texto do emitente p/ direita
    doc.image(logoPng, L + 6, y + 6, { fit: [76, 32], align: 'center', valign: 'center' });
    headTextX = L + 88;
    headTextW = 128;
  }
  // FIX (demanda usuario): nome do emitente desalinhado / "tudo muito junto" —
  // nome com espaco entre as linhas (lineGap) e bloco de endereco mais abaixo.
  doc.fontSize(8.5).font('Helvetica-Bold').text(tag(emit, 'xNome'), headTextX, y + 5, { width: headTextW, lineGap: 2 });
  var eEnd = bloco(emit, 'enderEmit');
  doc.fontSize(6.2).font('Helvetica').text(
    tag(eEnd, 'xLgr') + ', ' + tag(eEnd, 'nro') + ' ' + tag(eEnd, 'xBairro') + '\n' +
    tag(eEnd, 'xMun') + ' - ' + tag(eEnd, 'UF') + '  CEP ' + tag(eEnd, 'CEP') + '\n' +
    'CNPJ ' + cnpjFmt(tag(emit, 'CNPJ')) + '   IE ' + tag(emit, 'IE') + '\n' +
    'Fone ' + (tag(eEnd, 'fone') || '-'),
    headTextX, y + 31, { width: headTextW, lineGap: 1.2 }
  );

  doc.fontSize(13).font('Helvetica-Bold').text('DANFE', L + 215, y + 6, { width: 90, align: 'center' });
  doc.fontSize(5.5).font('Helvetica').text('Documento Auxiliar da Nota Fiscal Eletronica', L + 210, y + 22, { width: 100, align: 'center' });
  doc.fontSize(7).font('Helvetica-Bold').text((tag(ide, 'tpNF') === '1' ? '1 - SAIDA' : '0 - ENTRADA'), L + 210, y + 36, { width: 100, align: 'center' });
  doc.fontSize(8).text('N. ' + tag(ide, 'nNF') + '\nSERIE ' + tag(ide, 'serie'), L + 210, y + 48, { width: 100, align: 'center' });

  // Codigo de barras
  try {
    var png = await barcode(chave);
    doc.image(png, L + 320, y + 6, { width: W - 330, height: 30 });
  } catch (e) {
    doc.fontSize(6).text('(codigo de barras indisponivel)', L + 320, y + 16);
  }
  box(L + 315, y + 40, W - 315, 18);
  label(L + 315, y + 40, 'CHAVE DE ACESSO');
  doc.fontSize(7).font('Helvetica-Bold').text(chaveFmt(chave), L + 318, y + 49, { width: W - 322 });
  box(L + 315, y + 58, W - 315, 20);
  doc.fontSize(6).font('Helvetica').text(
    'Consulta de autenticidade no portal nacional da NF-e www.nfe.fazenda.gov.br/portal ou no site da SEFAZ autorizadora',
    L + 318, y + 62, { width: W - 322 }
  );
  y += hHead + 2;

  // --- Protocolo / natureza / forma de pagamento ---
  // FORMA DE PAGAMENTO (layout NF — pedido AJL): mapeia tPag/indPag/detPag
  var TPAG_LABEL = {
    '01': 'Dinheiro', '02': 'Cheque', '03': 'Cartão de crédito', '04': 'Cartão de débito',
    '05': 'Crédito loja', '10': 'Vale alimentação', '11': 'Vale presente', '12': 'Vale combustível',
    '13': 'Boleto bancário', '14': 'Depósito bancário', '15': 'PIX', '16': 'Transferência bancária',
    '17': 'Programa de fidelidade', '18': 'Crédito virtual', '19': 'Pagamento instantâneo (PIX)',
    '20': 'Pagamento instantâneo (outro)', '21': 'Crédito SIMPLES', '99': 'Outros',
  };
  var pagBlocos = blocos(infNFe, 'pag');
  var detPags = [];
  for (var pgB = 0; pgB < pagBlocos.length; pgB++) detPags = detPags.concat(blocos(pagBlocos[pgB], 'detPag'));
  if (!detPags.length) detPags = blocos(infNFe, 'detPag');
  var formaPagTxt = '';
  if (detPags.length > 0) {
    var tPag0 = tag(detPags[0], 'tPag');
    var indPag0 = tag(detPags[0], 'indPag');
    formaPagTxt = TPAG_LABEL[tPag0] || 'Outros';
    formaPagTxt += ' — ' + (indPag0 === '1' ? 'à prazo' : 'à vista');
    if (detPags.length > 1) formaPagTxt += ' (' + detPags.length + ' parcelas)';
  } else if (tag(total, 'vNF')) {
    formaPagTxt = 'Sem informação (a vista)';
  }
  campo(L, y, W * 0.40, 20, 'NATUREZA DA OPERACAO', tag(ide, 'natOp'), 7);
  campo(L + W * 0.40, y, W * 0.25, 20, 'FORMA DE PAGAMENTO', formaPagTxt, 7);
  campo(L + W * 0.65, y, W * 0.35, 20, 'PROTOCOLO DE AUTORIZACAO DE USO',
    (tag(prot, 'nProt') || '-') + '  ' + dataFmt(tag(prot, 'dhRecbto')), 7);
  y += 22;

  campo(L, y, W / 3, 20, 'INSCRICAO ESTADUAL', tag(emit, 'IE'), 7);
  campo(L + W / 3, y, W / 3, 20, 'INSC. ESTADUAL DO SUBST. TRIB.', tag(emit, 'IEST') || '', 7);
  campo(L + 2 * W / 3, y, W / 3, 20, 'CNPJ', cnpjFmt(tag(emit, 'CNPJ')), 7);
  y += 24;

  // --- Destinatario ---
  doc.fontSize(6).font('Helvetica-Bold').text('DESTINATARIO / REMETENTE', L, y); y += 8;
  var dEnd = bloco(dest, 'enderDest');
  campo(L, y, W * 0.55, 20, 'NOME / RAZAO SOCIAL', tag(dest, 'xNome'), 7);
  campo(L + W * 0.55, y, W * 0.25, 20, 'CNPJ / CPF', cnpjFmt(tag(dest, 'CNPJ') || tag(dest, 'CPF')), 7);
  campo(L + W * 0.80, y, W * 0.20, 20, 'DATA DA EMISSAO', dataFmt(tag(ide, 'dhEmi')), 7);
  y += 20;
  campo(L, y, W * 0.45, 20, 'ENDERECO', tag(dEnd, 'xLgr') + ', ' + tag(dEnd, 'nro'), 7);
  campo(L + W * 0.45, y, W * 0.25, 20, 'BAIRRO', tag(dEnd, 'xBairro'), 7);
  campo(L + W * 0.70, y, W * 0.15, 20, 'CEP', tag(dEnd, 'CEP'), 7);
  campo(L + W * 0.85, y, W * 0.15, 20, 'DATA SAIDA/ENTRADA', dataFmt(tag(ide, 'dhSaiEnt')) || '-', 7);
  y += 20;
  campo(L, y, W * 0.45, 20, 'MUNICIPIO', tag(dEnd, 'xMun'), 7);
  campo(L + W * 0.45, y, W * 0.10, 20, 'UF', tag(dEnd, 'UF'), 7);
  campo(L + W * 0.55, y, W * 0.15, 20, 'FONE', tag(dEnd, 'fone'), 7);
  campo(L + W * 0.70, y, W * 0.30, 20, 'INSCRICAO ESTADUAL', tag(dest, 'IE') || 'ISENTO', 7);
  y += 24;

  // --- Totais ---
  doc.fontSize(6).font('Helvetica-Bold').text('CALCULO DO IMPOSTO', L, y); y += 8;
  var c6 = W / 6;
  campo(L, y, c6, 20, 'BASE DE CALCULO DO ICMS', moeda(tag(total, 'vBC')), 7);
  campo(L + c6, y, c6, 20, 'VALOR DO ICMS', moeda(tag(total, 'vICMS')), 7);
  campo(L + 2 * c6, y, c6, 20, 'BASE DE CALCULO ICMS ST', moeda(tag(total, 'vBCST')), 7);
  campo(L + 3 * c6, y, c6, 20, 'VALOR DO ICMS ST', moeda(tag(total, 'vST')), 7);
  campo(L + 4 * c6, y, c6, 20, 'VALOR DO IPI', moeda(tag(total, 'vIPI')), 7);
  campo(L + 5 * c6, y, c6, 20, 'VALOR TOTAL DOS PRODUTOS', moeda(tag(total, 'vProd')), 7, true);
  y += 20;
  campo(L, y, c6, 20, 'VALOR DO FRETE', moeda(tag(total, 'vFrete')), 7);
  campo(L + c6, y, c6, 20, 'VALOR DO SEGURO', moeda(tag(total, 'vSeg')), 7);
  campo(L + 2 * c6, y, c6, 20, 'DESCONTO', moeda(tag(total, 'vDesc')), 7);
  campo(L + 3 * c6, y, c6, 20, 'OUTRAS DESPESAS', moeda(tag(total, 'vOutro')), 7);
  campo(L + 4 * c6, y, c6, 20, 'IPI DEVOLVIDO', moeda(tag(total, 'vIPIDevol')), 7);
  campo(L + 5 * c6, y, c6, 20, 'VALOR TOTAL DA NOTA', moeda(tag(total, 'vNF')), 8, true);
  y += 20;
  // AJL 17/11/2026: VALOR DO PIS / VALOR DA COFINS de volta no DANFE (transferência
  // FLN->Matriz saia sem nenhuma referencia a PIS/COFINS na impressao — usuario via
  // só IPI 0,00 e achou que faltavam os 3 impostos; o XML ja tinha PIS/COFINS).
  campo(L, y, c6 * 3, 20, 'VALOR DO PIS', moeda(tag(total, 'vPIS')), 7);
  campo(L + c6 * 3, y, c6 * 3, 20, 'VALOR DA COFINS', moeda(tag(total, 'vCOFINS')), 7);
  y += 20;
  // AJL 19/12/2026 — Reforma Tributária (IBS/CBS, NT 2025.002): exibir os totais do
  // bloco IBSCBSTot quando presentes ("a CBS não está aparecendo na NF" — Marcus).
  // v2.3: BASE IBS/CBS | VALOR DO IBS | VALOR DA CBS | TOTAL C/ IBS + CBS (vNFTot).
  // vNFTot é IRMÃO do IBSCBSTot dentro de <total> (leiaute NT 2025.002); vIBS/vCBS
  // são extraídos com casamento exato (não confundir com vIBSUF/vIBSMun/vDif).
  var ibsTotBlk = bloco(xml, 'IBSCBSTot');
  var vNFTotVal = tagExato(xml, 'vNFTot');
  if (ibsTotBlk && vNFTotVal) {
    campo(L, y, c6 * 2, 20, 'BASE DE CALCULO IBS/CBS', moeda(tagExato(ibsTotBlk, 'vBCIBSCBS')), 7);
    campo(L + c6 * 2, y, c6 * 2, 20, 'VALOR DO IBS', moeda(tagExato(ibsTotBlk, 'vIBS')), 7);
    campo(L + c6 * 4, y, c6 * 2, 20, 'VALOR DA CBS', moeda(tagExato(ibsTotBlk, 'vCBS')), 7, true);
    y += 20;
    campo(L, y, c6 * 4, 20, 'VALOR TOTAL DA NOTA', moeda(tag(total, 'vNF')), 7);
    // v1.2.103: a CBS agora soma no vNF (como IPI — planilha Marcus); o vNFTot
    // é o campo oficial da NT (vNF + IBS + IS) — rotulo neutro para os 2 modos.
    campo(L + c6 * 4, y, c6 * 2, 20, 'TOTAL NFTOT', moeda(vNFTotVal), 8, true);
  }
  y += 24;

  // --- Transportador ---
  var vol = bloco(transp, 'vol');
  doc.fontSize(6).font('Helvetica-Bold').text('TRANSPORTADOR / VOLUMES TRANSPORTADOS', L, y); y += 8;
  var transporta = bloco(transp, 'transporta');
  campo(L, y, W * 0.5, 20, 'NOME / RAZAO SOCIAL', tag(transporta, 'xNome') || '-', 7);
  campo(L + W * 0.5, y, W * 0.2, 20, 'FRETE POR CONTA', tag(transp, 'modFrete') === '0' ? '0-EMITENTE' : (tag(transp, 'modFrete') === '9' ? '9-SEM FRETE' : tag(transp, 'modFrete')), 7);
  campo(L + W * 0.7, y, W * 0.3, 20, 'CNPJ / CPF', cnpjFmt(tag(transporta, 'CNPJ') || tag(transporta, 'CPF')) || '-', 7);
  y += 20;
  campo(L, y, W * 0.2, 20, 'QUANTIDADE', tag(vol, 'qVol') || '-', 7);
  campo(L + W * 0.2, y, W * 0.2, 20, 'ESPECIE', tag(vol, 'esp') || '-', 7);
  campo(L + W * 0.4, y, W * 0.2, 20, 'MARCA', tag(vol, 'marca') || '-', 7);
  campo(L + W * 0.6, y, W * 0.2, 20, 'PESO BRUTO', tag(vol, 'pesoB') || '-', 7);
  campo(L + W * 0.8, y, W * 0.2, 20, 'PESO LIQUIDO', tag(vol, 'pesoL') || '-', 7);
  y += 24;

  // --- Itens ---
  doc.fontSize(6).font('Helvetica-Bold').text('DADOS DOS PRODUTOS / SERVICOS', L, y); y += 8;
  // AJL 23/10/2026 (demanda): coluna DESCRICAO maior — cabe produto + observação
  // completa (desconto dado a COD/NCM/CST/QTD/BC/ALQ/IPI, que sobram legíveis).
  // AJL 06/11/2026 (v2.2, NF 73630): larguras recalculadas — NCM (8 digitos),
  // UN (MT/PC), BC ICMS e V.IPI NAO quebram linha; cabecalho 'PIPI%' -> 'IPI %'
  // (typo) e rotulos curtos que cabem em 1 linha (sem vazamento p/ o item).
  var cols = [
    { t: 'COD', w: 0.045 }, { t: 'DESCRICAO', w: 0.283 }, { t: 'NCM', w: 0.065 },
    { t: 'CST', w: 0.036 }, { t: 'CFOP', w: 0.042 }, { t: 'UN', w: 0.032 },
    { t: 'QTD', w: 0.055 }, { t: 'V.UNIT', w: 0.07 }, { t: 'V.TOTAL', w: 0.07 },
    { t: 'BC ICMS', w: 0.064 }, { t: 'V.ICMS', w: 0.053 }, { t: 'ALQ %', w: 0.052 },
    { t: 'CST', w: 0.036 }, { t: 'V.IPI', w: 0.052 }, { t: 'IPI %', w: 0.045 },
  ];
  // Truncamento MANUAL com largura REAL da fonte (pdfkit quebra p/ a linha de
  // baixo mesmo com lineBreak:false — foi o que jogou 'IPI'/'%' dentro da
  // linha do item). Mede com widthOfString e corta com reticencias se precisar.
  var truncFit = function (s, maxPt, pt, bold) {
    s = String(s == null ? '' : s);
    if (!s) return '';
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(pt);
    if (doc.widthOfString(s) <= maxPt) return s;
    var cut = s;
    while (cut.length > 1 && doc.widthOfString(cut + '\u2026') > maxPt) cut = cut.slice(0, -1);
    return cut + '\u2026';
  };
  var x = L;
  // FIX (demanda usuario): linha do produto "grudada em cima e a esquerda" —
  // celula mais alta e texto com respiro vertical/horizontal.
  box(L, y, W, 14);
  cols.forEach(function (c) {
    var hTxt = truncFit(c.t, W * c.w - 8, 5, true);
    doc.fontSize(5).font('Helvetica-Bold')
      .text(hTxt, x + 3, y + 4, { width: W * c.w - 8, lineBreak: false });
    x += W * c.w;
  });
  y += 14;

  var dets = blocos(infNFe, 'det');
  dets.forEach(function (det) {
    if (y > doc.page.height - 130) { doc.addPage(); y = doc.page.margins.top; }
    var prod = bloco(det, 'prod');
    var icms = bloco(det, 'ICMS');
    var ipi = bloco(det, 'IPI');
    var ipiTrib = bloco(ipi, 'IPITrib');
    var ipiNT = bloco(ipi, 'IPINT');
    // AJL 23/10/2026: descrição longa (produto + observação) quebra em 2 linhas
    // dentro da célula em vez de cortar com reticências.
    var descTxt = String(tag(prod, 'xProd') || '');
    var h = descTxt.length > 52 ? 22 : 14;
    box(L, y, W, h);
    var vals = [
      tag(prod, 'cProd'), descTxt, tag(prod, 'NCM'),
      tag(icms, 'CST') || tag(icms, 'CSOSN'), tag(prod, 'CFOP'), tag(prod, 'uCom'),
      qtd(tag(prod, 'qCom')), moeda(tag(prod, 'vUnCom')), moeda(tag(prod, 'vProd')),
      moeda(tag(icms, 'vBC')), moeda(tag(icms, 'vICMS')),
      // AJL (demanda 6): %ICMS visivel por linha de produto no DANFE
      tag(icms, 'pICMS') ? (parseFloat(tag(icms, 'pICMS')) || 0).toFixed(2) + '%' : '',
      tag(ipiTrib, 'CST') || tag(ipiNT, 'CST') || '',
      moeda(tag(ipiTrib, 'vIPI')),
      tag(ipiTrib, 'pIPI') ? parseFloat(tag(ipiTrib, 'pIPI')).toFixed(2) : '',
    ];
    var xx = L;
    cols.forEach(function (c, i) {
      var align = i >= 6 ? 'right' : 'left';
      if (i === 1) {
        // descrição: permite quebra em até 2 linhas (célula mais alta)
        doc.fontSize(5.8).font('Helvetica')
          .text(String(vals[i] || ''), xx + 4, y + 4, { width: W * c.w - 6, ellipsis: true, align: 'left', height: h - 4, lineGap: 0.2 });
      } else {
        // v2.2: truncamento por largura REAL (nao deixa o valor quebrar p/ a
        // linha de baixo) + centralizacao VERTICAL da celula (ficava colado
        // no topo quando a descricao quebrava em varias linhas).
        var cellVal = truncFit(vals[i], W * c.w - 8, 5.8, false);
        var cellY = y + Math.max(4, (h - 7) / 2);
        doc.fontSize(5.8).font('Helvetica')
          .text(cellVal, xx + 4, cellY, { width: W * c.w - 8, lineBreak: false, ellipsis: true, align: align });
      }
      xx += W * c.w;
    });
    y += h;
  });
  y += 6;

  // --- Memoria de calculo do ICMS ST (AJL 24/11/2026 — demanda OURO PRETO 74330) ---
  // O cabecalho do DANFE so mostra BC ST e ST a pagar; MVA, aliquota ST e o ST
  // bruto (BCST x aliq) ficavam invisiveis e o cliente nao via o calculo ("tem que
  // aparecer TUDO"). Bloco dedicado com a mesma tabela do fornecedor: produto
  // total, aliq proprio, ICMS proprio, BC ST, MVA, aliq ST, ST bruto, ST a pagar
  // e total da NF. So aparece quando ha item com ICMS10 e ST calculada.
  var stDets = [];
  dets.forEach(function (d) {
    var c10 = bloco(bloco(d, 'ICMS'), 'ICMS10');
    if (c10 && (parseFloat(tag(c10, 'vBCST')) || 0) > 0) {
      stDets.push({ icms: c10 });
    }
  });
  if (stDets.length > 0) {
    if (y > doc.page.height - 160) { doc.addPage(); y = doc.page.margins.top; }
    doc.fontSize(6).font('Helvetica-Bold').text('MEMORIA DE CALCULO DO ICMS - SUBSTITUICAO TRIBUTARIA', L, y); y += 8;
    var mvaPct = 0, aliqST = 0, aliqProp = 0;
    var bcstTot = 0, vicmsstTot = 0, vicmsPropTot = 0;
    stDets.forEach(function (sd) {
      bcstTot += parseFloat(tag(sd.icms, 'vBCST')) || 0;
      vicmsstTot += parseFloat(tag(sd.icms, 'vICMSST')) || 0;
      vicmsPropTot += parseFloat(tag(sd.icms, 'vICMS')) || 0;
      mvaPct = parseFloat(tag(sd.icms, 'pMVAST')) || 0;
      aliqST = parseFloat(tag(sd.icms, 'pICMSST')) || 0;
      aliqProp = parseFloat(tag(sd.icms, 'pICMS')) || 0;
    });
    var stBruto = Math.round(bcstTot * aliqST / 100 * 100) / 100;
    var pctBr = function (n) { return (n || 0).toFixed(2).replace('.', ',') + '%'; };
    var stRow = function (lab1, v1, lab2, v2, lab3, v3, b3) {
      campo(L, y, W / 3, 18, lab1, v1, 7, false);
      campo(L + W / 3, y, W / 3, 18, lab2, v2, 7, false);
      campo(L + 2 * W / 3, y, W / 3, 18, lab3, v3, 7, b3);
      y += 18;
    };
    stRow('VALOR DO PRODUTO TOTAL', 'R$ ' + moeda(tag(total, 'vProd')),
      'ALIQUOTA DO ICMS PROPRIO', pctBr(aliqProp),
      'VALOR DO ICMS PROPRIO', 'R$ ' + moeda(vicmsPropTot));
    stRow('BASE DE CALCULO DO ST', 'R$ ' + moeda(bcstTot),
      'PERCENTUAL DE MVA', pctBr(mvaPct),
      'ALIQUOTA DO ICMS ST', pctBr(aliqST));
    stRow('VALOR DO ICMS ST (BRUTO)', 'R$ ' + moeda(stBruto),
      'VALOR DO ICMS ST A PAGAR', 'R$ ' + moeda(vicmsstTot),
      'VALOR TOTAL DA NOTA', 'R$ ' + moeda(tag(total, 'vNF')), true);
    y += 4;
  }

  // --- Dados adicionais ---
  if (y > doc.page.height - 90) { doc.addPage(); y = doc.page.margins.top; }
  doc.fontSize(6).font('Helvetica-Bold').text('DADOS ADICIONAIS', L, y); y += 8;
  var infoAd = (homolog ? 'AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL. ' : '') +
    (tag(infAdic, 'infCpl') || '') + ' ' + (tag(infAdic, 'infAdFisco') || '');
  // AJL 19/12/2026: resumo IBS/CBS nos DADOS ADICIONAIS (Reforma Tributária)
  var ibsResumoBlk = bloco(xml, 'IBSCBSTot');
  var ibsResumoNFTot = tagExato(xml, 'vNFTot');
  if (ibsResumoBlk && ibsResumoNFTot) {
    infoAd = 'IBS R$ ' + moeda(tagExato(ibsResumoBlk, 'vIBS')) + ' + CBS R$ ' + moeda(tagExato(ibsResumoBlk, 'vCBS')) +
      ' (base R$ ' + moeda(tagExato(ibsResumoBlk, 'vBCIBSCBS')) + ') - Total da nota c/ IBS+CBS: R$ ' +
      moeda(ibsResumoNFTot) + '. ' + infoAd;
  }
  // Incluir numero do pedido de venda se disponivel
  if (opts.saleOrderNumber) {
    if (infoAd.indexOf('Pedido') === -1) {
      infoAd = 'Pedido: ' + opts.saleOrderNumber + '. ' + infoAd;
    }
  }
  box(L, y, W, 60);
  doc.fontSize(6.5).font('Helvetica').text(infoAd.trim() || '-', L + 4, y + 4, { width: W - 8, height: 52 });
  y += 66;

  // --- NF-e(s) REFERENCIADA(S) (AJL 04/11/2026 — Transferência entre lojas) ---
  // Chaves de <NFref><refNFe> do <ide> (venda a ordem entregue em outra loja,
  // CFOP 5122/6122/6123 na IDA; chave da NF de ida 6152 no RETORNO).
  var ideBlc = bloco(infNFe, 'ide');
  var refs = blocos(ideBlc, 'NFref').map(function (r) { return tag(r, 'refNFe'); }).filter(Boolean);
  if (refs.length > 0) {
    if (y > doc.page.height - 90) { doc.addPage(); y = doc.page.margins.top; }
    doc.fontSize(6).font('Helvetica-Bold').text('NF-E REFERENCIADA(S)', L, y); y += 8;
    var porLinha = 2;
    var linhas = Math.ceil(refs.length / porLinha);
    var colW = W / porLinha;
    for (var ri = 0; ri < linhas; ri++) {
      if (y > doc.page.height - 50) { doc.addPage(); y = doc.page.margins.top; }
      box(L, y, W, 13);
      for (var ci = 0; ci < porLinha; ci++) {
        var refVal = refs[ri * porLinha + ci];
        if (!refVal) break;
        if (ci > 0) doc.moveTo(L + colW * ci, y).lineTo(L + colW * ci, y + 13).stroke();
        doc.fontSize(6.3).font('Helvetica')
          .text(chaveFmt(refVal), L + colW * ci + 4, y + 4, { width: colW - 8, lineBreak: false, ellipsis: true });
      }
      y += 13;
    }
    y += 4;
  }

  // --- Cobranca (Duplicatas / Boleto) ---
  var cobr = bloco(infNFe, 'cobr');
  var dups = blocos(cobr, 'dup');
  if (dups.length > 0) {
    if (y > doc.page.height - 60) { doc.addPage(); y = doc.page.margins.top; }
    doc.fontSize(6).font('Helvetica-Bold').text('FATURA / DUPLICATAS', L, y); y += 8;
    var fatBlock = bloco(cobr, 'fat');
    var fatNum = tag(fatBlock, 'nFat');
    var fatOrig = moeda(tag(fatBlock, 'vOrig'));
    var fatLiq = moeda(tag(fatBlock, 'vLiq'));
    campo(L, y, W * 0.30, 18, 'NUMERO', fatNum, 6.5);
    campo(L + W * 0.30, y, W * 0.35, 18, 'VALOR ORIGINAL', fatOrig, 6.5);
    campo(L + W * 0.65, y, W * 0.35, 18, 'VALOR LIQUIDO', fatLiq, 6.5);
    y += 20;
    // Duplicatas com vencimento e valor
    var dupColW = W / Math.min(dups.length, 6);
    var dupX = L;
    dups.forEach(function (dup, di) {
      if (di > 0 && di % 6 === 0) { y += 18; dupX = L; }
      if (y > doc.page.height - 40) { doc.addPage(); y = doc.page.margins.top; }
      var nDup = tag(dup, 'nDup');
      var dVenc = tag(dup, 'dVenc');
      var vDup = moeda(tag(dup, 'vDup'));
      box(dupX, y, dupColW, 18);
      doc.fontSize(5).font('Helvetica').text('Dup ' + nDup, dupX + 2, y + 2, { width: dupColW - 4, lineBreak: false });
      doc.fontSize(5.5).font('Helvetica').text(dVenc + '  R$ ' + vDup, dupX + 2, y + 9, { width: dupColW - 4, lineBreak: false, ellipsis: true });
      dupX += dupColW;
    });
    y += 22;
  }

  // --- Boleto (linha digitavel / codigo de barras) ---
  // Busca dados de boleto no infAdic (formato: Boleto: NN=xxx LD=xxx CB=xxx)
  // Ou via opts.boletoData passado pelo sieg-odoo-emit
  var boletoMatch = infoAd.match(/Boleto:\s*NN[=:]\s*(\S+)(?:\s+LD[=:]\s*(\S+))?(?:\s+CB[=:]\s*(\S+))?/i);
  // Tambem busca linha digitavel no padrao 47 digitos
  var ldMatch = infoAd.match(/(\d{5}\.\d{5}\s\d{5}\.\d{6}\s\d{5}\.\d{6}\s\d{1}\s\d{14})/);
  // Dados do boleto via opts
  var optBoletos = opts.boletoData || [];
  if (boletoMatch || ldMatch || optBoletos.length > 0) {
    if (y > doc.page.height - 80) { doc.addPage(); y = doc.page.margins.top; }
    doc.fontSize(6).font('Helvetica-Bold').text('BOLETO', L, y); y += 8;
    // Se temos boletos via opts, mostrar cada um
    if (optBoletos.length > 0) {
      for (var bi = 0; bi < optBoletos.length; bi++) {
        var bol = optBoletos[bi];
        if (y > doc.page.height - 50) { doc.addPage(); y = doc.page.margins.top; }
        var bolH = 36;
        box(L, y, W, bolH);
        if (bol.nosso_numero) {
          doc.fontSize(6).font('Helvetica').text('Nosso Numero: ' + bol.nosso_numero, L + 4, y + 3, { width: W - 8 });
        }
        if (bol.linha_digitavel) {
          doc.fontSize(6).font('Helvetica').text('Linha Digitavel: ' + bol.linha_digitavel, L + 4, y + 11, { width: W - 8 });
        }
        if (bol.codigo_barras) {
          try {
            var bolPng3 = await barcode(bol.codigo_barras);
            doc.image(bolPng3, L + 4, y + 21, { width: W - 12, height: 12 });
          } catch (e) {
            doc.fontSize(5.5).font('Helvetica').text('Cod. Barras: ' + bol.codigo_barras, L + 4, y + 22, { width: W - 8 });
          }
        }
        y += bolH + 2;
      }
    } else if (boletoMatch) {
      box(L, y, W, 36);
      var nnBol = boletoMatch[1] || '';
      var ldBol = boletoMatch[2] || '';
      var cbBol = boletoMatch[3] || '';
      if (nnBol) {
        doc.fontSize(6).font('Helvetica').text('Nosso Numero: ' + nnBol, L + 4, y + 3, { width: W - 8 });
      }
      if (ldBol) {
        doc.fontSize(6).font('Helvetica').text('Linha Digitavel: ' + ldBol, L + 4, y + 12, { width: W - 8 });
      }
      if (cbBol) {
        try {
          var bolPng = await barcode(cbBol);
          doc.image(bolPng, L + 4, y + 21, { width: W - 12, height: 12 });
        } catch (e) {
          doc.fontSize(5.5).font('Helvetica').text('Cod. Barras: ' + cbBol, L + 4, y + 22, { width: W - 8 });
        }
      }
      y += 40;
    } else if (ldMatch) {
      box(L, y, W, 36);
      doc.fontSize(6).font('Helvetica').text('Linha Digitavel:', L + 4, y + 3, { width: W - 8 });
      doc.fontSize(7).font('Helvetica-Bold').text(ldMatch[1], L + 4, y + 12, { width: W - 8 });
      var cbDigits = ldMatch[1].replace(/[^0-9]/g, '');
      if (cbDigits.length >= 44) {
        try {
          var bolPng2 = await barcode(cbDigits.substring(0, 44));
          doc.image(bolPng2, L + 4, y + 23, { width: W - 12, height: 12 });
        } catch (e) {}
      }
      y += 40;
    }
  }

  doc.fontSize(5.5).fillColor('#666')
    .text('DANFE gerado pelo middleware AJL (emissao propria com certificado A1) em ' + dataFmt(new Date().toISOString()), L, y);

  doc.end();
  return done;
}

module.exports = { gerarDanfePdf };
