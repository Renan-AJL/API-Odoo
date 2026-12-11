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
 * Fluxo AJL (botões Emitir/Cancelar Boleto Credix na fatura + cron de segurança):
 *   1. POST /v2/orders            — cria o pedido com parcelas (boletos BolePix)
 *   2. comprador aceita no portal — Accepted
 *   3. POST /v2/invoices/xml      — NF-e autorizada é enviada (rota própria, fase 2)
 *   4. Captured                   — boletos nascem (repayments) com PDF/código de barras
 *   5. CrediPay antecipa D+1, desconta a taxa e repassa o líquido à AJL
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
  }).catch(function(e) {
    var corpo = (e.response && e.response.data) || {};
    var msg = corpo.message || e.message;
    var code = corpo.code || ('HTTP ' + ((e.response && e.response.status) || '???'));
    var err = new Error('CrediPay [' + code + ']: ' + msg);
    err.credixCode = corpo.code || null;
    err.credixContext = corpo.context || (corpo.errors || null);
    err.httpStatus = (e.response && e.response.status) || null;
    logger.error('CrediPay ' + method + ' ' + path + ' falhou: ' + msg);
    throw err;
  });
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
// HTML dos boletos (repayments) para a aba Credix da fatura
// ------------------------------------------------------------
function boletosHtml(order) {
  var reps = (order && order.repayments) || [];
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
  criarPedido: criarPedido,
  obterPedido: obterPedido,
  cancelarPedido: cancelarPedido,
  buscarPedidos: buscarPedidos,
  montarInstallments: montarInstallments,
  boletosHtml: boletosHtml,
  resumoPedido: resumoPedido,
  baseUrl: baseUrl,
};
