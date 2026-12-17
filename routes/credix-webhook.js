/**
 * routes/credix-webhook.js — Webhooks CrediPay (Credix) v1.2.60
 * =============================================================
 * Recebe os eventos do portal do vendedor (aba Webhooks — configurar a URL
 * https://api-odoo-rhzf.onrender.com/api/v1/credix/webhook e os eventos):
 *
 *   order.buyer.accepted / order.accepted — cliente aceitou o pedido → 'aceito'
 *                             (o catálogo Svix do portal expõe 'order.accepted';
 *                              os dois nomes são aceitos e tratados igual)
 *   order.captured          — XML da NF-e aceito → BOLETOS GERADOS → 'capturado'
 *   order.partially_captured— captura parcial
 *   order.validation.failed — XML recusado → 'falha_validacao' (corrigir e recapturar)
 *   repayment.created       — novo boleto criado → atualiza tabela de boletos
 *   repayment.processing    — boleto em processamento bancário
 *   repayment.settled       — boleto compensado / reembolso concluído
 *   repayment.cancelled     — boleto cancelado → atualiza tabela de boletos
 *
 *   credit-limit.* (increase.finished / underwrite.finished) chegam inscritos no
 *   painel e são respondidos 200 sem tratamento (sem risco de retries).
 *
 * Assinatura Svix: headers svix-id / svix-timestamp / svix-signature;
 * HMAC-SHA256 do conteúdo "<id>.<ts>.<body-bruto>" com a chave CREDIX_WEBHOOK_SECRET
 * (base64 após o prefixo whsec_). Verificação manual — sem dependência nova.
 * Sem o secret configurado no Render, o evento é aceito e apenas registrado
 * (staging). Este router é montado ANTES do express.json no server.js porque
 * a assinatura cobre o body BRUTO.
 */
var express = require('express');
var crypto = require('crypto');
var router = express.Router();
var { getOdooClient } = require('../services/odoo-api');
var credix = require('../services/credix');
var logger = require('../utils/logger');

var TOLERANCIA_SEG = 600; // 10 min (clock do emissor pode desandar um pouco)

function verificarSvix(req, secret) {
  var id = req.header('svix-id');
  var ts = req.header('svix-timestamp');
  var sig = req.header('svix-signature');
  if (!id || !ts || !sig) throw new Error('cabeçalhos svix-id/svix-timestamp/svix-signature ausentes');
  var agora = Math.floor(Date.now() / 1000);
  var t = parseInt(ts, 10);
  if (!t || Math.abs(agora - t) > TOLERANCIA_SEG) throw new Error('timestamp do webhook fora da tolerância');
  var chave = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  var conteudo = id + '.' + ts + '.' + req.body.toString('utf-8');
  var esperado = 'v1,' + crypto.createHmac('sha256', chave).update(conteudo).digest('base64');
  var candidatas = String(sig).split(' ');
  for (var i = 0; i < candidatas.length; i++) {
    if (candidatas[i] === esperado) return true;
  }
  throw new Error('assinatura não confere');
}

async function odooExec(model, method, args, kwargs) {
  var oc = getOdooClient();
  if (!oc.uid) await oc.authenticate();
  return oc.execute(model, method, args, kwargs);
}

// Localiza a fatura: order id (x_studio_credix_order_id) ou externalId (nome da fatura)
// CONVENCAO Odoo 19 (odoo-api.js): odooExec(modelo, metodo, ARGS, KWARGS) — para
// search/search_read, ARGS = [DOMINIO] (o dominio vai EMBRULHADO: [[folha,...]]).
// Dominio "achatado" (folhas soltas em args) faz o Odoo responder
// "Domain() invalid item in domain" ou "got multiple values for argument 'fields'"
// (v1.2.63 — bug dormiu desde a v1.2.60 porque o webhook nunca tinha recebido evento).
async function acharFatura(orderId, externalId, metadataInvoiceId) {
  if (orderId) {
    var porId = await odooExec('account.move', 'search_read',
      [[['x_studio_credix_order_id', '=', String(orderId)]]],
      { fields: ['id', 'name', 'x_studio_credix_status'], limit: 1 });
    if (porId && porId.length) return porId[0];
  }
  if (metadataInvoiceId && parseInt(metadataInvoiceId, 10)) {
    var porNum = await odooExec('account.move', 'search_read',
      [[['id', '=', parseInt(metadataInvoiceId, 10)]]],
      { fields: ['id', 'name', 'x_studio_credix_status'], limit: 1 });
    if (porNum && porNum.length) return porNum[0];
  }
  if (externalId) {
    var porNome = await odooExec('account.move', 'search_read',
      [[['name', '=', String(externalId)], ['move_type', '=', 'out_invoice']]],
      { fields: ['id', 'name', 'x_studio_credix_status'], limit: 1 });
    if (porNome && porNome.length) return porNome[0];
  }
  return null;
}

function extrairOrderId(data) {
  return (data && (data.orderId || data.order_id || data.id)) || null;
}

// ============================================================
// v1.2.65 — Eventos de LIMITE DE CRÉDITO (Consulta Credix no Contato)
// credit-limit.underwrite.finished / credit-limit.increase.finished:
// o payload tem buyerTaxId (CNPJ do cliente) e NÃO tem orderId — o
// destino é o res.partner, localizado pelo CNPJ (vat, com/sem máscara).
// Grava status/limites nos campos x_credix_* e posta o resultado no chatter.
// ============================================================
function mascararCnpj(d) {
  return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
}

async function acharParceiroPorCnpj(digits) {
  var variantes = [digits, mascararCnpj(digits)];
  var parceiros = await odooExec('res.partner', 'search_read',
    [[['vat', 'in', variantes]]],
    { fields: ['id', 'name', 'vat'], limit: 1 });
  return (parceiros && parceiros.length) ? parceiros[0] : null;
}

async function tratarEventoLimite(tipo, data, res) {
  var digits = credix.soDigitos((data && data.buyerTaxId) || '');
  if (digits.length !== 14) {
    logger.warn('[CREDIX-WH] ' + tipo + ' sem buyerTaxId válido — ignorado');
    return res.json({ success: true, ignorado: 'credit-limit sem buyerTaxId' });
  }
  try {
    var parceiro = await acharParceiroPorCnpj(digits);
    if (!parceiro) {
      logger.warn('[CREDIX-WH] ' + tipo + ' — parceiro não encontrado para CNPJ ' + digits);
      return res.json({ success: true, ignorado: 'parceiro não encontrado' });
    }
    var status = String((data && data.status) || '');
    var motivo = (data && data.reason) || null;
    var requestId = String((data && (data.id || data.requestId)) || '');
    var aumento = tipo.indexOf('.increase.') !== -1;
    var vals = { x_credix_analysis_date: new Date().toISOString().replace('T', ' ').slice(0, 19) };
    var corpo = '';
    if (status === 'Finished') {
      var buyer = await credix.buscarComprador(digits);
      var resumo = credix.resumoComprador(buyer);
      vals.x_credix_credit_status = 'aprovado';
      if (resumo) {
        vals.x_credix_approved_limit = resumo.limite_aprovado;
        vals.x_credix_available_limit = resumo.limite_disponivel;
        vals.x_limite_disponivel_consulta = resumo.limite_disponivel;
        vals.x_credix_eligible = resumo.elegivel && resumo.onboarded;
        vals.x_credix_buyer_id = resumo.buyer_id;
      }
      corpo = '<b>WEBHOOK CREDIPAY (' + tipo + ')</b><br/>'
        + (aumento ? 'AUMENTO DE LIMITE CONCLUÍDO — ' : 'ANÁLISE DE CRÉDITO CONCLUÍDA — cliente APROVADO.<br/>')
        + 'Limite aprovado: <b>' + (resumo ? resumo.limite_aprovado.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '—') + '</b>'
        + ' · Disponível: <b>' + (resumo ? resumo.limite_disponivel.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '—') + '</b>'
        + ' · Prazo máx.: ' + ((resumo && resumo.prazo_dias) || 0) + ' dias';
    } else if (status === 'Rejected') {
      vals.x_credix_credit_status = 'recusado';
      corpo = '<b>WEBHOOK CREDIPAY (' + tipo + ')</b><br/>ANÁLISE ' + (aumento ? 'DE AUMENTO ' : '') + 'RECUSADA pela CrediPay. Motivo: ' + (motivo || '—')
        + '<br/>A CrediPay NÃO permite nova tentativa automática para CNPJs recusados.';
    } else if (status === 'Failed') {
      vals.x_credix_credit_status = 'falha';
      corpo = '<b>WEBHOOK CREDIPAY (' + tipo + ')</b><br/>FALHA no processamento da ' + (aumento ? 'solicitação de aumento' : 'análise')
        + '. Motivo: ' + (motivo || '—')
        + ((data && (data.retryAfter || data.retry_after)) ? '<br/>Nova tentativa sugerida após: ' + (data.retryAfter || data.retry_after) : '<br/>Nova tentativa sugerida após 24h.');
    } else {
      return res.json({ success: true, ignorado: 'status ' + status + ' sem tratamento' });
    }
    if (requestId) vals.x_credix_request_id = requestId;
    await odooExec('res.partner', 'write', [[parceiro.id], vals]);
    // Odoo 19: message_post é KEYWORD-ONLY — args = [[ids]], corpo vai em kwargs
    await odooExec('res.partner', 'message_post', [[parceiro.id]], {
      body: corpo, message_type: 'comment', subtype_xmlid: 'mail.mt_note',
    });
    logger.info('[CREDIX-WH] ' + tipo + ' CNPJ ' + digits + ' -> parceiro ' + parceiro.id + ' (' + status + ')');
    return res.json({ success: true });
  } catch (e) {
    logger.error('[CREDIX-WH] falhou tratar ' + tipo + ': ' + e.message);
    return res.status(500).json({ success: false, message: e.message });
  }
}

router.post('/', async function(req, res) {
  var secret = process.env.CREDIX_WEBHOOK_SECRET || '';
  if (secret) {
    try {
      verificarSvix(req, secret);
    } catch (e) {
      logger.error('[CREDIX-WH] assinatura inválida: ' + e.message);
      return res.status(401).json({ success: false, message: 'Assinatura Svix inválida: ' + e.message });
    }
  } else {
    logger.warn('[CREDIX-WH] CREDIX_WEBHOOK_SECRET não configurado — evento aceito SEM verificação de assinatura (staging)');
  }

  var evento = null;
  try {
    evento = JSON.parse(req.body.toString('utf-8'));
  } catch (eParse) {
    return res.status(400).json({ success: false, message: 'body não é JSON' });
  }
  var tipo = String(evento.type || evento.event || '').trim();
  var data = evento.data || evento;
  var orderId = extrairOrderId(data);
  var externalId = (data && (data.externalId || (data.metadata && data.metadata.externalId))) || null;
  var invoiceMetaId = (data && (data.odoo_invoice_id || (data.metadata && data.metadata.odoo_invoice_id))) || null;
  logger.info('[CREDIX-WH] ' + tipo + ' order=' + (orderId || '?') + ' externalId=' + (externalId || '?'));

  // v1.2.65: eventos de limite de crédito não têm orderId — destino é o CONTATO
  if (tipo.indexOf('credit-limit.') === 0) {
    return tratarEventoLimite(tipo, data, res);
  }

  if (!tipo || (!orderId && !externalId && !invoiceMetaId)) {
    // evento sem dados suficientes — 200 para não gerar rajada de retries
    return res.json({ success: true, ignorado: 'sem tipo/orderId' });
  }

  try {
    var move = await acharFatura(orderId, externalId, invoiceMetaId);
    if (!move) {
      logger.warn('[CREDIX-WH] fatura não encontrada para ' + tipo + ' order=' + (orderId || '?'));
      return res.json({ success: true, ignorado: 'fatura não encontrada' });
    }
    var notas = { sucesso: [], html: null, novoStatus: null };

    // pedido pode ter mudado de estado — reler na CrediPay quando o evento diz respeito ao pedido
    var order = null;
    if (orderId) {
      try { order = await credix.obterPedido(orderId); } catch (eO) { /* segue sem order */ }
    }

    if (tipo === 'order.buyer.accepted' || tipo === 'order.accepted') {
      notas.novoStatus = order ? credix.mapStatus(order.displayStatus || order.status) : 'aceito';
      notas.sucesso.push('CLIENTE aceitou o pedido na CrediPay — NF-e será capturada automaticamente (ciclo de 30 min).');
    } else if (tipo === 'order.captured' || tipo === 'order.partially_captured') {
      notas.novoStatus = 'capturado';
      notas.sucesso.push('NF-e VALIDADA pela CrediPay — BOLETOS GERADOS e enviados automaticamente ao cliente.');
      if (order) notas.html = credix.boletosHtml(order);
    } else if (tipo === 'order.validation.failed') {
      notas.novoStatus = 'falha_validacao';
      var motivos = (data && (data.errors || data.reason || data.message)) || evento.errors || '';
      if ((!motivos || motivos === '') && order && order.errors) motivos = order.errors; // v1.2.72: detalhe no próprio pedido
      if (Array.isArray(motivos)) motivos = motivos.slice(0, 6).map(function(m) {
        return typeof m === 'string' ? m : (m && (m.message || m.error || m.errorCode)) || JSON.stringify(m);
      }).join(' | ');
      notas.sucesso.push('CrediPay RECUSOU o XML da NF-e (order.validation.failed). Motivo: ' + (motivos || '—') + '<br/>Corrija e reenvie (nova captura do mesmo pedido).');
    } else if (tipo === 'repayment.created') {
      notas.novoStatus = null; // não mexe no status — só refresca a tabela de boletos
      notas.sucesso.push('Novo boleto criado na CrediPay (repayment.created).');
      if (order) notas.html = credix.boletosHtml(order);
    } else if (tipo === 'repayment.processing') {
      notas.sucesso.push('Boleto em processamento bancário na CrediPay.');
    } else if (tipo === 'repayment.settled') {
      notas.sucesso.push('Boleto COMPENSADO na CrediPay (repayment.settled).');
    } else if (tipo === 'repayment.cancelled') {
      notas.novoStatus = null; // só refresca a tabela de boletos
      notas.sucesso.push('Boleto CANCELADO na CrediPay (repayment.cancelled).');
      if (order) notas.html = credix.boletosHtml(order);
    } else {
      logger.info('[CREDIX-WH] evento sem tratamento: ' + tipo);
      return res.json({ success: true, ignorado: 'evento sem tratamento' });
    }

    var vals = {};
    if (notas.novoStatus) vals.x_studio_credix_status = notas.novoStatus;
    if (notas.html) vals.x_studio_credix_boletos_html = notas.html;
    if (Object.keys(vals).length) {
      await odooExec('account.move', 'write', [[move.id], vals]);
    }
    // v1.2.74 — PDF do boleto como ARQUIVO anexo (padrão, demanda do Marcus 16/12).
    // Eventos com boletos: captura (boletos nascem), criação e cancelamento.
    // Idempotente por nome do anexo; falha não derruba o evento (200).
    var anexouPdf = false;
    if (order && ['order.captured', 'order.partially_captured', 'repayment.created', 'repayment.cancelled'].indexOf(tipo) >= 0) {
      try {
        var anexos = await credix.anexarBoletosPdf(odooExec, { id: move.id, name: move.name }, order);
        if (anexos && anexos.length) {
          anexouPdf = anexos.some(function(a) { return a.status === 'anexado' || a.status === 'ja_anexado'; });
          logger.info('[CREDIX-WH] anexos boleto (' + tipo + '): ' + JSON.stringify(anexos));
        }
      } catch (eAn) {
        logger.error('[CREDIX-WH] anexar PDFs dos boletos falhou (evento segue 200): ' + eAn.message);
      }
    }
    // v1.2.74 — quando o PDF já foi anexado ao chatter, NÃO repetir a tabela de
    // boletos no post do webhook (o quadro completo — linha digitável + PDF —
    // já está na mensagem do anexo, mt_comment visível ao cliente). Sem anexo,
    // mantém a tabela com os links como antes (informação preservada).
    if (notas.sucesso.length) {
      // Odoo 19: message_post é KEYWORD-ONLY — args = [[ids]], corpo vai em kwargs
      await odooExec('account.move', 'message_post', [[move.id]], {
        body: '<b>WEBHOOK CREDIPAY</b> (' + tipo + ')<br/>' + notas.sucesso.join('<br/>')
          + (notas.html && !anexouPdf ? '<br/>' + notas.html : ''),
        message_type: 'comment', subtype_xmlid: 'mail.mt_note',
      });
    }
    // v1.2.80 — LIMITE DISPONÍVEL do contato sempre fresco: eventos do pedido/
    // boletos mudam o limite reservado na CrediPay e o res.partner precisa
    // refletir (LUCOL: gravado 162.948 vs. real 160.068 após o 1º pedido).
    // Idempotente (só grava quando muda); falha não derruba o evento (200).
    try {
      var taxIdWh = credix.soDigitos((order && order.buyer && order.buyer.taxId) || (data && data.buyerTaxId) || '');
      if (taxIdWh.length === 14) {
        var limWh = await credix.atualizarLimitesParceiro(odooExec, taxIdWh, 'webhook ' + tipo);
        if (limWh && limWh.mudou) {
          logger.info('[CREDIX-WH] limite parceiro atualizado (' + tipo + ')');
        }
      }
    } catch (eLim) {
      logger.error('[CREDIX-WH] atualizar limite do parceiro falhou (evento segue 200): ' + eLim.message);
    }
    return res.json({ success: true });
  } catch (e) {
    logger.error('[CREDIX-WH] falhou processar ' + tipo + ': ' + e.message);
    // 500 faz a Svix reentregar — comportamento desejado para falhas transitáveis
    return res.status(500).json({ success: false, message: e.message });
  }
});

module.exports = router;
