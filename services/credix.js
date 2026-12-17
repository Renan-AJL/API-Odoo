/**
 * services/credix.js - Cliente CrediPay (Credix) v1
 * =================================================
 * API oficial: https://docs.credipay.credix.finance (API v2)
 * Auth: header X-CREDIPAY-API-KEY
 * Ambientes:
 *   - Staging: https://api.pre.credix.finance (chave de testes — sem impacto financeiro)
 *   - Produção: https://api.credix.finance  (chave liberada pela CrediPay após
 *     validação da integração)
 *
 * Fluxo AJL COMPLETO (v1.2.60, alinhado com o suporte CrediPay de 11/12/2026):
 *   1. GET  /v2/buyers?taxId=...           — cadastro/elegibilidade/LIMITE disponível/prazo
 *   2. POST /v2/orders                     — cria o pedido e RESERVA o limite (boletos
 *      BolePix NÃO nascem aqui — só depois da NF aceita)
 *   3. Cliente confirma o pedido por e-mail (televendas) — Created → Accepted
 *      (webhook order.buyer.accepted)
 *   4. POST /v2/orders/{id}/capture        — XML da NF-e AUTORIZADA pela SEFAZ
 *      (multipart/form-data campo 'invoice') — validação assíncrona
 *   5. Captured (webhook order.captured)   — boletos nascem (repayments) e vão
 *      automaticamente ao comprador; validation.failed = corrigir e recapturar
 *   6. Cancel antes da NF (cancel) / Reembolso após NF (POST /v2/orders/{id}/refund)
 *   7. CrediPay antecipa D+1, desconta a taxa e repassa o líquido à AJL
 *
 * Taxas validadas pelo Marcus (09/12/2026) — usadas pela REGRA DO PEDIDO
 * (automação AJL · Credix: taxa por parcelas/margem no Odoo):
 *   30D = 2,50% | 30/60 = 3,78% | 30/60/90 = 5,08% | 30/60/90/120 = 6,41%
 */

const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');

// ------------------------------------------------------------
// Formas de pagamento Credix -> parcelas (mesma distribuição dos
// account.payment.term criados no Odoo em 09/12/2026)
// ------------------------------------------------------------
var FORMAS_CREDIX = {
  '30D':        { parcelas: 1, termDays: [30],             percentuais: [100] },
  '30/60':      { parcelas: 2, termDays: [30, 60],         percentuais: [50, 50] },
  '30/60/90':   { parcelas: 3, termDays: [30, 60, 90],     percentuais: [33.33, 33.33, 33.34] },
  '30/60/90/120': { parcelas: 4, termDays: [30, 60, 90, 120], percentuais: [25, 25, 25, 25] },
};

function mapForma(forma) {
  forma = String(forma || '');
  if (forma.indexOf('Credix') === -1) return null;
  var chaves = ['30/60/90/120', '30/60/90', '30/60', '30D']; // mais específicas primeiro
  for (var i = 0; i < chaves.length; i++) {
    if (forma.indexOf(chaves[i]) !== -1) return chaves[i];
  }
  return null;
}

// Mapa de status CrediPay -> status Odoo (x_studio_credix_status)
var STATUS_MAP = {
  New: 'criado', Created: 'criado', WaitingForOtp: 'criado',
  Accepted: 'aceito',
  // v1.2.60: o webhook de aceite dispara com o pedido em WaitingForInvoice —
  // ambos significam "cliente confirmou, pode enviar a NF"
  WaitingForInvoice: 'aguardando_nf', Validating: 'aguardando_nf',
  Captured: 'capturado', PartiallyCaptured: 'capturado',
  ValidationFailed: 'falha_validacao', NfValidationFailed: 'falha_validacao',
  Cancelled: 'cancelado', Expired: 'cancelado',
  PartiallyRefunded: 'reembolso_parcial', FullyRefunded: 'reembolso_total',
};

function mapStatus(status) {
  return STATUS_MAP[status] || String(status || '').toLowerCase() || 'criado';
}

function centavos(valor) {
  return Math.round((parseFloat(valor || 0) + Number.EPSILON) * 100);
}

function soDigitos(s) {
  return String(s || '').replace(/\D+/g, '');
}

function fmtData(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(0, 10);
  var dd = String(d.getUTCDate()).padStart(2, '0');
  var mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return dd + '/' + mm + '/' + d.getUTCFullYear();
}

function fmtMoeda(cents) {
  return 'R$ ' + ((cents || 0) / 100).toFixed(2).replace('.', ',');
}

// ------------------------------------------------------------
// Cliente HTTP da CrediPay
// ------------------------------------------------------------
function baseUrl() {
  return (config.credix && config.credix.baseUrl) || 'https://api.pre.credix.finance';
}

function trataErro(method, path) {
  return function(e) {
    var corpo = (e.response && e.response.data) || {};
    var msg = corpo.message || e.message;
    var code = corpo.code || ('HTTP ' + ((e.response && e.response.status) || '???'));
    var err = new Error('CrediPay [' + code + ']: ' + msg);
    err.credixCode = corpo.code || null;
    err.credixContext = corpo.context || (corpo.errors || null);
    err.httpStatus = (e.response && e.response.status) || null;
    logger.error('CrediPay ' + method + ' ' + path + ' falhou: ' + msg);
    throw err;
  };
}

function credixRequest(method, path, data, timeoutMs) {
  var key = (config.credix && config.credix.apiKey) || '';
  if (!key) {
    return Promise.reject(new Error('CREDIX_API_KEY não configurada no serviço'));
  }
  return axios({
    method: method,
    url: baseUrl() + path,
    data: data || undefined,
    timeout: timeoutMs || 60000,
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-CREDIPAY-API-KEY': key,
    },
  }).then(function(r) {
    return r.data;
  }).catch(trataErro(method, path));
}

// ----------------------------------------------------------
// CAPTURE (v1.2.60): envia o XML da NF-e AUTORIZADA (nfeProc
// com protNFe/cStat 100) via multipart/form-data campo 'invoice'.
// A resposta 200 só significa "captura ACEITA" — a validação final
// é assíncrona: acompanhar por GET /v2/orders/{id} (Validating →
// Captured) ou webhook order.captured.
// ----------------------------------------------------------
function capturarPedido(orderId, xmlBuffer, filename) {
  var key = (config.credix && config.credix.apiKey) || '';
  if (!key) {
    return Promise.reject(new Error('CREDIX_API_KEY não configurada no serviço'));
  }
  if (!Buffer.isBuffer(xmlBuffer) || !xmlBuffer.length) {
    return Promise.reject(new Error('XML da NF-e vazio — nada a capturar'));
  }
  var boundary = '----credixcapture' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  var head = Buffer.from('--' + boundary + '\r\n'
    + 'Content-Disposition: form-data; name="invoice"; filename="' + (filename || 'NF-e.xml') + '"\r\n'
    + 'Content-Type: application/xml\r\n\r\n', 'utf-8');
  var tail = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf-8');
  var corpo = Buffer.concat([head, xmlBuffer, tail]);
  return axios({
    method: 'POST',
    url: baseUrl() + '/v2/orders/' + orderId + '/capture',
    data: corpo,
    timeout: 90000,
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'multipart/form-data; boundary=' + boundary,
      'X-CREDIPAY-API-KEY': key,
    },
  }).then(function(r) {
    return r.data;
  }).catch(trataErro('POST', '/v2/orders/' + orderId + '/capture'));
}

// REEMBOLSO (pós-capture): o cancelamento só vale ANTES da NF; após
// capturar, a volta é POST /v2/orders/{id}/refund.
function reembolsarPedido(orderId, valorCents) {
  return credixRequest('POST', '/v2/orders/' + orderId + '/refund', {
    refundAmountCents: parseInt(valorCents, 10),
  }, 90000);
}

// ------------------------------------------------------------
// Consultas e comandos
// ------------------------------------------------------------
function buscarComprador(taxId) {
  // Comprador não cadastrado NÃO é erro de fluxo: a CrediPay devolve 404
  // BUYER_NOT_FOUND_ERROR — tratamos como "ainda não é comprador" (null)
  // para que a rota /processar mostre a mensagem operacional correta.
  return credixRequest('GET', '/v2/buyers?taxId=' + soDigitos(taxId)).catch(function(e) {
    if (e.credixCode === 'BUYER_NOT_FOUND_ERROR') return null;
    throw e;
  }).then(function(r) {
    if (r === null || r === undefined) return null;
    var lista = (r && r.data) || [];
    return lista.length ? lista[0] : null;
  });
}

function criarPedido(payload) {
  return credixRequest('POST', '/v2/orders', payload, 90000);
}

function obterPedido(orderId) {
  return credixRequest('GET', '/v2/orders/' + orderId);
}

function cancelarPedido(orderId) {
  return credixRequest('POST', '/v2/orders/' + orderId + '/cancel');
}

function buscarPedidos(query) {
  return credixRequest('POST', '/v2/orders/search', { query: String(query || ''), page: 1, items: 20 });
}

// ------------------------------------------------------------
// v1.2.82 — LEVANTAMENTO de compradores: GET /v2/buyers SEM taxId
// lista TODOS os compradores do vendedor (doc oficial: paginação com
// page/take 1-100 + total no corpo). Fonte da planilha CNPJ/nome/
// limite aprovado/limite disponível. SOMENTE LEITURA.
// ------------------------------------------------------------
function listarCompradores(pagina, take) {
  var p = Math.max(1, parseInt(pagina || 1, 10) || 1);
  var t = Math.min(100, Math.max(1, parseInt(take || 100, 10) || 100));
  return credixRequest('GET', '/v2/buyers?page=' + p + '&take=' + t);
}

// ------------------------------------------------------------
// Análise de crédito (v1.2.65 — Consulta Credix no Contato)
// Doc: "0. Criação de compradores" — POST /v2/credit-limit/request
// dispara a análise (assíncrona: ~2 min na metade dos casos; 2% passam
// de 30 min) e GET /v2/credit-limit/request/:id consulta o andamento.
// Status da análise: Created | Pending | Finished | Failed | Rejected
// Política de retry da CrediPay: Failed → retry em 24h; Rejected → nunca.
// ------------------------------------------------------------
function solicitarAnaliseCredito(buyerTaxId, sellerTaxId) {
  return credixRequest('POST', '/v2/credit-limit/request', {
    buyerTaxId: soDigitos(buyerTaxId),
    sellerTaxId: soDigitos(sellerTaxId || (config.credix && config.credix.sellerTaxId) || '22603750000190'),
  }, 60000);
}

function consultarAnaliseCredito(requestId) {
  return credixRequest('GET', '/v2/credit-limit/request/' + encodeURIComponent(requestId));
}

// Resumo padronizado do comprador (GET /v2/buyers) para o Odoo:
// campos confirmados na doc oficial (docs_api-usage-authentication.md):
//   id, taxId, availableCreditLimitAmountCents, creditLimitAmountCents,
//   eligible, maxPaymentTermDays, name, onboarded (+ frozen observado em prod)
function resumoComprador(buyer) {
  if (!buyer) return null;
  return {
    buyer_id: String(buyer.id || ''),
    tax_id: soDigitos(buyer.taxId || ''),
    nome: String(buyer.name || ''),
    limite_aprovado: Math.round((buyer.creditLimitAmountCents || 0)) / 100,
    limite_disponivel: Math.round((buyer.availableCreditLimitAmountCents || 0)) / 100,
    prazo_dias: parseInt(buyer.maxPaymentTermDays || 0, 10) || 0,
    elegivel: !!buyer.eligible,
    onboarded: !!buyer.onboarded,
    frozen: !!buyer.frozen,
  };
}

// ------------------------------------------------------------
// v1.2.80 — LIMITE DISPONÍVEL sempre fresco no CONTATO (demanda AJL
// 18/12/2026 — COMERCIAL LUCOL LTDA: contato gravava disponível =
// aprovado 162.948 mesmo após o 1º pedido reservar 2.880 → real 160.068).
// CAUSA: o POST /v2/orders RESERVA o limite e o cancel/refund LIBERA,
// mas só a Consulta/Atualizar Credix e os webhooks de análise gravavam
// no res.partner — pedidos nunca refrescavam o disponível.
// FONTE ÚNICA: GET /v2/buyers (availableCreditLimitAmountCents já reflete
// pedidos/boletos). Grava os MESMOS campos da Consulta Credix
// (x_credix_approved_limit / x_credix_available_limit /
// x_limite_disponivel_consulta / x_studio_limite_de_credito_consulta_cliente)
// e posta nota no chatter SOMENTE quando o valor muda (sem spam).
// Regra v1.2.71 preservada: STAGING nunca grava. Erro nunca derruba o
// chamador — devolve {atualizado:false, motivo}.
// ------------------------------------------------------------
function mascararCnpj(d) {
  return String(d || '').replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
}

async function atualizarLimitesParceiro(odooExec, taxId, motivo) {
  var digits = soDigitos(taxId);
  if (digits.length !== 14) return { atualizado: false, motivo: 'CNPJ inválido' };
  if (baseUrl().indexOf('pre.') !== -1) {
    return { atualizado: false, motivo: 'STAGING — nada gravado (regra v1.2.71)' };
  }
  try {
    var buyer = await buscarComprador(digits);
    if (!buyer) return { atualizado: false, motivo: 'comprador não encontrado' };
    var resumo = resumoComprador(buyer);
    var variantes = [digits, mascararCnpj(digits)];
    var parceiros = await odooExec('res.partner', 'search_read',
      [[['vat', 'in', variantes]]],
      { fields: ['id', 'name', 'x_credix_available_limit', 'x_credix_approved_limit'], limit: 5 });
    if (!parceiros || !parceiros.length) {
      return { atualizado: false, motivo: 'parceiro não encontrado no Odoo' };
    }
    var mudou = [];
    var ids = [];
    for (var i = 0; i < parceiros.length; i++) {
      var p = parceiros[i];
      ids.push(p.id);
      if (Math.abs((p.x_credix_available_limit || 0) - resumo.limite_disponivel) > 0.005
        || Math.abs((p.x_credix_approved_limit || 0) - resumo.limite_aprovado) > 0.005) {
        mudou.push(p);
      }
    }
    if (!mudou.length) {
      return { atualizado: true, mudou: 0, parceiros: ids, resumo: resumo, motivo: 'valores já conferem' };
    }
    // quirk Odoo 19 (mesmo padrão do credix-webhook.js tratarEventoLimite):
    // res.partner tem automação (BaseAutomation) — o vals do write tem de ir
    // POSICIONAL em args; por kwargs o wrapper queixa "missing vals"
    await odooExec('res.partner', 'write', [ids, {
      x_credix_approved_limit: resumo.limite_aprovado,
      x_credix_available_limit: resumo.limite_disponivel,
      x_limite_disponivel_consulta: resumo.limite_disponivel,
      x_studio_limite_de_credito_consulta_cliente: resumo.limite_disponivel,
      x_credix_buyer_id: resumo.buyer_id,
      x_credix_eligible: resumo.elegivel && resumo.onboarded,
    }]);
    for (var j = 0; j < mudou.length; j++) {
      await odooExec('res.partner', 'message_post', [[mudou[j].id]], {
        body: '<b>LIMITE CREDIPAY ATUALIZADO</b> (' + String(motivo || 'sincronização') + ')<br/>'
          + 'Limite aprovado: <b>' + resumo.limite_aprovado.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) + '</b>'
          + ' · Disponível: <b>' + resumo.limite_disponivel.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) + '</b>'
          + ' (antes: ' + (mudou[j].x_credix_available_limit || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 }) + ')'
          + ' · Prazo máx.: ' + resumo.prazo_dias + ' dias'
          + '<br/><i>Fonte: limite oficial da CrediPay (GET /v2/buyers) — o disponível reflete os pedidos que reservam o limite.</i>',
        message_type: 'comment', subtype_xmlid: 'mail.mt_note',
      });
    }
    logger.info('[CREDIX] limite parceiro ' + digits + ' atualizado (' + motivo + '): aprovado '
      + resumo.limite_aprovado + ' / disponível ' + resumo.limite_disponivel + ' — ' + mudou.length + ' contato(s)');
    return { atualizado: true, mudou: mudou.length, parceiros: ids, resumo: resumo };
  } catch (e) {
    logger.error('[CREDIX] atualizarLimitesParceiro ' + digits + ': ' + e.message);
    return { atualizado: false, motivo: e.message };
  }
}

// ------------------------------------------------------------
// Parcelas: distribui o valor da fatura conforme a forma
// ------------------------------------------------------------
function montarInstallments(forma, valorBaseCents) {
  var m = mapForma(forma);
  if (!m) throw new Error('Forma Credix não reconhecida: ' + forma);
  var cfg = FORMAS_CREDIX[m];
  var installments = [];
  var soma = 0;
  for (var i = 0; i < cfg.parcelas; i++) {
    var valor;
    if (i === cfg.parcelas - 1) {
      valor = valorBaseCents - soma; // última leva o resto (centavos)
    } else {
      valor = Math.floor(valorBaseCents * cfg.percentuais[i] / 100);
    }
    soma += valor;
    installments.push({ termDays: cfg.termDays[i], faceValueCents: valor });
  }
  return { chave: m, cfg: cfg, installments: installments };
}

// ------------------------------------------------------------
// v1.2.79 — Parcelas com DATA DE VENCIMENTO personalizada (maturityDate)
// Demanda AJL 17/12/2026: escolher as datas dos boletos CrediPay como já se
// faz no boleto Itaú (parcelas editáveis — demanda 22/10/2026, fonte
// x_fatura.parcela). A doc oficial do POST /v2/orders (InstallmentsDto)
// aceita, POR parcela, termDays OU maturityDate ("Deve ser fornecida essa ou
// termDays, mas não ambos") — hoje o /processar só envia termDays e a
// CrediPay calcula os vencimentos = emissão da NF + dias, com rolagem para
// dia útil (comprovado na 75531: 16/12 + 30/60/90 -> 15/01, 15/02 (domingo
// +1) e 16/03).
//
// parcelasCfg: [{numero, data (YYYY-MM-DD), valor}] lidas do x_fatura.parcela
// Regras de segurança:
//   - contagem das parcelas configuradas DEVE ser igual à da forma — senão
//     segue o plano termDays (comportamento atual, nada muda);
//   - data no passado/inválida -> descarta a personalização inteira (nunca
//     envia plano misto) e devolve o motivo;
//   - soma dos valores configurados bate com o valor base (± R$ 0,02) ->
//     usa os VALORES personalizados (última leva o ajuste de centavos);
//     senão usa só as DATAS e mantém a distribuição da forma.
// maturityDate é enviado como T03:00:00.000Z (meia-noite no fuso de Brasília
// — o mesmo formato que a CrediPay devolve nos repayments.dueDate).
// ------------------------------------------------------------
function montarInstallmentsComDatas(forma, valorBaseCents, parcelasCfg) {
  var base = montarInstallments(forma, valorBaseCents);
  var saidaPadrao = { installments: base.installments, datas: null, motivo: null,
    chave: base.chave, cfg: base.cfg };
  var cfg = (parcelasCfg || []).filter(function(p) {
    return p && /^\d{4}-\d{2}-\d{2}$/.test(String(p.data || ''));
  }).sort(function(a, b) {
    return (parseInt(a.numero, 10) || 0) - (parseInt(b.numero, 10) || 0);
  });
  if (!cfg.length || cfg.length !== base.cfg.parcelas) return saidaPadrao;

  // datas no passado/invalidas -> não personaliza (o boleto não pode nascer vencido)
  var hoje = new Date(); hoje.setUTCHours(0, 0, 0, 0);
  var datas = [];
  for (var i = 0; i < cfg.length; i++) {
    var d = new Date(String(cfg[i].data) + 'T12:00:00Z');
    if (isNaN(d.getTime()) || d < hoje) {
      saidaPadrao.motivo = 'data de vencimento no passado/inválida (' + cfg[i].data + ') — usando prazos da forma';
      return saidaPadrao;
    }
    datas.push(String(cfg[i].data));
  }

  // valores configurados batem com o valor base? usa-os; senão só as datas
  var somaCfg = 0, temValor = true;
  for (var v = 0; v < cfg.length; v++) {
    var val = Math.round((parseFloat(cfg[v].valor) || 0) * 100);
    if (!(val > 0)) { temValor = false; break; }
    somaCfg += val;
  }
  var installments = [];
  if (temValor && Math.abs(somaCfg - valorBaseCents) <= 2) {
    var acumulado = 0;
    for (var j = 0; j < cfg.length; j++) {
      var cents = Math.round((parseFloat(cfg[j].valor) || 0) * 100);
      if (j === cfg.length - 1) cents = valorBaseCents - acumulado; // centavos na última
      acumulado += cents;
      installments.push({ maturityDate: datas[j] + 'T03:00:00.000Z', faceValueCents: cents });
    }
  } else {
    for (var k = 0; k < base.installments.length; k++) {
      installments.push({ maturityDate: datas[k] + 'T03:00:00.000Z', faceValueCents: base.installments[k].faceValueCents });
    }
  }
  return { installments: installments, datas: datas, motivo: null,
    valoresPersonalizados: temValor && Math.abs(somaCfg - valorBaseCents) <= 2,
    chave: base.chave, cfg: base.cfg };
}

// ------------------------------------------------------------
// HTML dos boletos (repayments) para a aba Credix da fatura
// ------------------------------------------------------------
function boletosHtml(order) {
  // v1.2.78: ordena por vencimento — a API devolve repayments em ordem instável
  var reps = (((order && order.repayments) || []).slice()).sort(function (a, b) {
    return String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
  });
  if (!reps.length) {
    return '<p style="margin:4px 0;color:#666">Boletos ainda não foram emitidos — nascem quando o pedido é '
      + '<b>Captured</b> (após o cliente aceitar e a NF-e ser validada pela CrediPay).</p>';
  }
  var linhas = reps.map(function(rp) {
    return '<tr>'
      + '<td style="padding:4px 8px;border:1px solid #ddd">' + fmtData(rp.dueDate) + '</td>'
      + '<td style="padding:4px 8px;border:1px solid #ddd">' + fmtMoeda(rp.totalAmountCents) + '</td>'
      + '<td style="padding:4px 8px;border:1px solid #ddd">' + (rp.status || '—') + '</td>'
      + '<td style="padding:4px 8px;border:1px solid #ddd"><code style="font-size:11px">'
      + (rp.paymentCode || (rp.pixEmv ? 'PIX (código no PDF)' : '—')) + '</code></td>'
      + '<td style="padding:4px 8px;border:1px solid #ddd">'
      + (rp.pdfUrl ? '<a href="' + rp.pdfUrl + '">PDF</a>' : '—') + '</td>'
      + '</tr>';
  }).join('');
  return '<table style="border-collapse:collapse;width:100%;font-size:12px">'
    + '<tr><th style="padding:4px 8px;border:1px solid #ddd;background:#f3f3f3">Vencimento</th>'
    + '<th style="padding:4px 8px;border:1px solid #ddd;background:#f3f3f3">Valor</th>'
    + '<th style="padding:4px 8px;border:1px solid #ddd;background:#f3f3f3">Status</th>'
    + '<th style="padding:4px 8px;border:1px solid #ddd;background:#f3f3f3">Código</th>'
    + '<th style="padding:4px 8px;border:1px solid #ddd;background:#f3f3f3">Boleto</th></tr>'
    + linhas + '</table>';
}

// ------------------------------------------------------------
// v1.2.74 — PDF do boleto como ARQUIVO anexo ao chatter (PADRÃO)
// Demanda do Marcus (16/12/2026): na fatura só havia o LINK na aba CrediPay;
// agora todo boleto com pdfUrl é BAIXADO e anexado como arquivo ao chatter
// (ir.attachment + message_post com attachment_ids), nos caminhos
// order.captured / order.partially_captured / repayment.created /
// repayment.cancelled (webhook) e /processar (registro do pedido).
// Idempotente: anexo = Boleto_CrediPay_<fatura>_<venc>[_i_de_N].pdf — se já
// existe attachment com esse nome (evento reentregado pela Svix, 2º evento do
// mesmo boleto), pula download e mensagem. Falha de download NÃO derruba o
// fluxo do chamador (console.warn — segue com o link na aba CrediPay).
// Attachment usa o padrão do odoo-push (raw base64 + mimetype — o campo
// 'datas' com 'mimetype' asserta no Odoo 19).
// ------------------------------------------------------------
async function anexarBoletosPdf(odooExec, fatura, order) {
  // v1.2.78: itera por vencimento (cópia ordenada) — ordem estável das mensagens
  var reps = (((order && order.repayments) || []).slice()).sort(function (a, b) {
    return String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
  });
  var resultado = [];
  for (var i = 0; i < reps.length; i++) {
    var rp = reps[i] || {};
    if (!rp.pdfUrl) continue;
    var nomeBase = 'Boleto_CrediPay_'
      + String((fatura && fatura.name) || (fatura && fatura.id) || 'FATURA').replace(/[^A-Za-z0-9._-]/g, '_');
    var venc = rp.dueDate ? String(rp.dueDate).substring(0, 10) : '';
    if (venc) nomeBase += '_' + venc;
    // v1.2.78 (17/12/2026 — fatura 75531): sufixo DETERMINÍSTICO pela DUPLICATA do
    // boleto (rp.duplicata/documentNumber '75531-2' -> '2de3'), NÃO pela posição
    // do array (i+1). A API devolve repayments em ordem INSTÁVEL (2-1-3 na 75531)
    // — nomes variavam entre chamadas e a idempotência por nome falhava,
    // duplicando anexos a cada /status ou webhook.
    var dup = String(rp.duplicata || '');
    if (!dup && rp.documentNumber) dup = String(rp.documentNumber).split('-').pop() || '';
    if (!dup) dup = String(i + 1);
    if (reps.length > 1) nomeBase += '_' + dup + 'de' + reps.length;
    var nome = nomeBase + '.pdf';
    // idempotência: attachment com o mesmo nome já amarrado a esta fatura?
    var existente = null;
    try {
      existente = await odooExec('ir.attachment', 'search_read',
        [[['res_model', '=', 'account.move'], ['res_id', '=', fatura.id], ['name', '=', nome]]],
        { fields: ['id'], limit: 1 });
    } catch (eS) { existente = null; }
    if (existente && existente.length) {
      resultado.push({ boleto: i + 1, nome: nome, attachment_id: existente[0].id, status: 'ja_anexado' });
      continue;
    }
    // download do PDF (BTG/CrediPay) — nunca derruba o fluxo
    var pdfB64 = null;
    try {
      var respPdf = await axios.get(rp.pdfUrl, {
        responseType: 'arraybuffer', timeout: 30000, maxContentLength: 8 * 1024 * 1024,
      });
      var buf = Buffer.from(respPdf.data);
      if (buf.length > 5 && buf.slice(0, 5).toString('ascii') === '%PDF-') {
        pdfB64 = buf.toString('base64');
      } else {
        console.warn('[CREDIX-ANEXO] resposta não é PDF (magic bytes), pulado: ' + rp.pdfUrl);
      }
    } catch (eD) {
      console.warn('[CREDIX-ANEXO] download falhou (' + nome + '), segue com link: ' + eD.message);
    }
    if (!pdfB64) {
      resultado.push({ boleto: i + 1, nome: nome, status: 'download_falhou' });
      continue;
    }
    var attId = await odooExec('ir.attachment', 'create', [{
      name: nome,
      raw: pdfB64,
      mimetype: 'application/pdf',
      res_model: 'account.move',
      res_id: fatura.id,
      description: 'Boleto CrediPay pedido ' + (order.id || ''),
    }]);
    if (Array.isArray(attId)) attId = attId[0]; // Odoo 19 pode devolver aninhado
    var bodyAnexo = '<b>Boleto CrediPay (PDF) anexado</b> — pedido ' + (order.id || '')
      + '<br/><b>Vencimento:</b> ' + fmtData(rp.dueDate)
      + ' · <b>Valor:</b> ' + fmtMoeda(rp.totalAmountCents)
      + (rp.paymentCode ? '<br/><b>Linha digitável:</b> ' + rp.paymentCode : '')
      + '<br/>Arquivo: ' + nome;
    try {
      await odooExec('account.move', 'message_post', [[fatura.id]], {
        body: bodyAnexo,
        message_type: 'comment', subtype_xmlid: 'mail.mt_comment',
        attachment_ids: [attId],
      });
    } catch (eMp) {
      // quirk do trial: message_post com attachment_ids pode falhar —
      // posta sem e depois liga o anexo à mensagem (write mail.message)
      var msgId = await odooExec('account.move', 'message_post', [[fatura.id]], {
        body: bodyAnexo,
        message_type: 'comment', subtype_xmlid: 'mail.mt_comment',
      });
      if (Array.isArray(msgId)) msgId = msgId[0];
      await odooExec('mail.message', 'write', [[msgId]],
        { attachment_ids: [[4, attId]] });
    }
    resultado.push({ boleto: i + 1, nome: nome, attachment_id: attId, status: 'anexado' });
  }
  return resultado;
}

// Mensagem operacional por status do pedido (v1.2.60) — aparece no chatter
// e na resposta das rotas, explicando O QUE FALTA para o boleto nascer.
function mensagemOperacional(status) {
  var st = String(status || '');
  if (st === 'Created' || st === 'New' || st === 'WaitingForOtp') {
    return 'Pedido criado e limite reservado na CrediPay. O CLIENTE (comprador CrediPay) recebeu um e-mail da CrediPay para ACEITAR o pedido — os boletos só nascem depois do aceite e da NF-e validada. Quando o cliente aceitar (webhook order.buyer.accepted), o ciclo automático de 30 min envia a NF-e (capture) sem intervenção.';
  }
  if (st === 'Accepted' || st === 'WaitingForInvoice') {
    return 'Pedido CONFIRMADO pelo cliente. Próximo passo: enviar o XML da NF-e autorizada (capture) — é automático quando a NF está autorizada. Os boletos nascem quando a CrediPay valida o XML (status Captured).';
  }
  if (st === 'Validating') {
    return 'XML da NF-e em VALIDAÇÃO na CrediPay. Os boletos nascem quando a validação termina (webhook order.captured) — acompanhado automaticamente a cada 30 min.';
  }
  if (st === 'Captured' || st === 'PartiallyCaptured') {
    return 'NF-e validada e BOLETOS GERADOS — a CrediPay os envia automaticamente ao cliente.';
  }
  if (st === 'ValidationFailed' || st === 'NfValidationFailed') {
    return 'A CrediPay RECUSOU o XML da NF-e (order.validation.failed). Confira o motivo no chatter, corrija e reenvie (nova captura do MESMO pedido — limite continua reservado).';
  }
  if (st === 'Cancelled') {
    return 'Pedido CANCELADO na CrediPay (limite liberado). Para reemitir, clique Emitir Boleto Credix novamente.';
  }
  if (st === 'Expired') {
    return 'Pedido EXPIROU na CrediPay (cliente não aceitou a tempo). Cancele este boleto e emita novamente.';
  }
  if (st === 'PartiallyRefunded' || st === 'FullyRefunded') {
    return 'Pedido com reembolso registrado na CrediPay.';
  }
  return '';
}

// ----------------------------------------------------------
// PAINEL DE WEBHOOKS (Svix): a organização AJL não tem a aba
// Webhooks visível no portal do vendedor. A doc oficial define
// GET /v2/webhooks/session -> { url, token } do painel Svix,
// válidos por 7 dias, para registrar o endpoint dos webhooks.
// ----------------------------------------------------------
function obterSessaoWebhooks() {
  return credixRequest('GET', '/v2/webhooks/session');
}

// Resumo em HTML para o chatter
function resumoPedido(order, extra) {
  var fees = ((order.invoices && order.invoices[0] && order.invoices[0].fees) || null);
  var linhas = [
    '<b>Pedido CrediPay:</b> ' + (order.id || '—'),
    '<b>Status:</b> ' + (order.displayStatus || order.status || '—'),
    '<b>Cliente (comprador CrediPay):</b> ' + ((order.buyer && (order.buyer.name + ' (' + order.buyer.taxId + ')')) || '—'),
    '<b>Total:</b> ' + fmtMoeda(order.totalAmountCents),
  ];
  if (fees) {
    linhas.push('<b>Taxa efetiva:</b> ' + (fees.totalFee * 100).toFixed(2).replace('.', ',')
      + '% · Líquido a receber: ' + fmtMoeda(((order.invoices[0].expectedPayoutCents) || 0)));
  }
  if (extra) linhas.push(extra);
  return linhas.join('<br/>');
}

module.exports = {
  FORMAS_CREDIX: FORMAS_CREDIX,
  mapForma: mapForma,
  mapStatus: mapStatus,
  centavos: centavos,
  soDigitos: soDigitos,
  buscarComprador: buscarComprador,
  solicitarAnaliseCredito: solicitarAnaliseCredito,
  consultarAnaliseCredito: consultarAnaliseCredito,
  resumoComprador: resumoComprador,
  atualizarLimitesParceiro: atualizarLimitesParceiro,
  criarPedido: criarPedido,
  obterPedido: obterPedido,
  capturarPedido: capturarPedido,
  reembolsarPedido: reembolsarPedido,
  cancelarPedido: cancelarPedido,
  buscarPedidos: buscarPedidos,
  listarCompradores: listarCompradores,
  montarInstallments: montarInstallments,
  montarInstallmentsComDatas: montarInstallmentsComDatas,
  boletosHtml: boletosHtml,
  anexarBoletosPdf: anexarBoletosPdf,
  resumoPedido: resumoPedido,
  mensagemOperacional: mensagemOperacional,
  obterSessaoWebhooks: obterSessaoWebhooks,
  baseUrl: baseUrl,
};
