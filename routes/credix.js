/**
 * routes/credix.js - Boletos CrediPay (Credix) para faturas AJL
 * =================================================================
 * Chamado pelas Server Actions do Odoo (Emitir/Cancelar Boleto Credix)
 * e pelo cron "AJL · Confirmar Baixa CrediPay" (30 min).
 *
 *   POST /api/v1/credix/processar       {odoo_id, forma}
 *   POST /api/v1/credix/cancelar        {odoo_id}
 *   GET  /api/v1/credix/status/:odooId
 *   GET  /api/v1/credix/ping            — testa a chave e o ambiente
 *
 * Credenciais: env CREDIX_API_KEY + CREDIX_BASE_URL (staging/produção).
 */
var express = require('express');
var router = express.Router();
var { apiKeyAuth } = require('../middleware/auth');
var config = require('../config');
var { getOdooClient } = require('../services/odoo-api');
var credix = require('../services/credix');
var logger = require('../utils/logger');

// ============================================================
// Helpers Odoo (JSON-RPC via odoo-api)
// ============================================================
async function odooExec(model, method, args, kwargs) {
  var oc = getOdooClient();
  if (!oc.uid) await oc.authenticate();
  return oc.execute(model, method, args, kwargs);
}

function lerFatura(odooId) {
  // search_read e seguro para registro inexistente (read direto em id que
  // nao existe devolve [] no Odoo 19, mas evitamos qualquer edge case)
  return odooExec('account.move', 'search_read', [[['id', '=', odooId]]], {
    fields: ['name', 'move_type', 'state', 'amount_total', 'amount_residual',
      'partner_id', 'invoice_line_ids', 'x_studio_forma_de_pagamento',
      'x_studio_nfe_status', 'x_studio_credix_order_id', 'x_studio_credix_cancelado'],
    limit: 1,
  }).then(function(rows) {
    if (!rows || !rows.length) throw new Error('Fatura ' + odooId + ' não encontrada no Odoo');
    return rows[0];
  });
}

function lerParceiro(partnerId) {
  // 11/12/2026: este Odoo NAO tem cnpj_cpf/legal_name em res.partner
  // ("Invalid field" derruba o read inteiro) — o documento vive em vat.
  return odooExec('res.partner', 'read', [[partnerId]], {
    fields: ['name', 'email', 'phone', 'zip', 'street', 'city', 'state_id', 'vat', 'parent_id'],
  }).then(function(rows) { return rows && rows.length ? rows[0] : null; });
}

function lerLinhas(invoiceLineIds) {
  return odooExec('account.move.line', 'read', [invoiceLineIds], {
    fields: ['product_id', 'name', 'quantity', 'price_unit', 'display_type'],
  }).then(function(lines) {
    return (lines || []).filter(function(l) { return !l.display_type && l.product_id; });
  });
}

function cnpjParceiro(p) {
  return credix.soDigitos(p.vat || p.cnpj_cpf || '');
}

function contatoInfo(p) {
  var nome = String(p.name || '').trim();
  var partes = nome.split(/\s+/);
  var email = p.email || '';
  var fone = credix.soDigitos(p.phone || '');
  if (!email) {
    return { erro: 'O cliente ' + nome + ' está sem e-mail cadastrado. A CrediPay exige o contato do comprador (e-mail e telefone). Complete o cadastro do cliente no Odoo e tente de novo.' };
  }
  return { email: email, phone: fone || '11999999999', name: partes[0] || 'Cliente',
    lastName: partes.slice(1).join(' ') || 'Comprador' };
}

function localEntrega(p) {
  var cep = credix.soDigitos(p.zip || '');
  if (!cep || !p.street || !p.city || !(p.state_id && p.state_id[1])) {
    return { erro: 'Endereço de entrega incompleto para a CrediPay (precisa de rua, cidade, estado e CEP). Cliente: ' + (p.name || '') };
  }
  return { address1: p.street, city: p.city, region: String(p.state_id[1]).replace(/\s*\(BR\)\s*$/i, ''),
    postalCode: cep, country: 'Brazil' };
}

// Erros agregados da CrediPay (ORDER_VALIDATION_AGGREGATE_ERROR traz
// context/errors[]) — resumimos os itens no texto do erro que chega ao Odoo.
function msgErroCredix(e) {
  var msg = e.message;
  try {
    var ctx = e.credixContext;
    var itens = Array.isArray(ctx) ? ctx : (ctx && ctx.errors);
    if (!itens && ctx && (ctx.message || ctx.error)) itens = [ctx];
    if (Array.isArray(itens) && itens.length) {
      var extras = itens.slice(0, 5).map(function(item) {
        if (!item) return '';
        if (typeof item === 'string') return item;
        return item.message || item.error
          || (item.errorCode ? item.errorCode + ': ' + (item.detail || '') : '')
          || JSON.stringify(item);
      }).filter(Boolean);
      if (extras.length) msg += ' — CrediPay: ' + extras.join(' | ');
    }
  } catch (ex) { /* o resumo nunca pode quebrar o retorno do erro */ }
  return msg;
}

// ============================================================
// POST /processar — cria o pedido CrediPay da fatura
// ============================================================
router.post('/processar', apiKeyAuth, async function(req, res) {
  var odooId = parseInt((req.body && req.body.odoo_id) || 0, 10);
  var forma = (req.body && req.body.forma) || '';
  if (!odooId) {
    return res.json({ success: false, message: 'odoo_id obrigatório' });
  }
  try {
    var inv = await lerFatura(odooId);
    if (String(inv.x_studio_forma_de_pagamento || '').indexOf('Credix') === -1) {
      return res.json({ success: false, message: 'A forma de pagamento da fatura não é Credix.' });
    }
    if (inv.x_studio_credix_order_id && !inv.x_studio_credix_cancelado) {
      return res.json({ success: false, message: 'Esta fatura já tem pedido CrediPay (' + inv.x_studio_credix_order_id + '). Cancele antes de reemitir.' });
    }
    if (inv.x_studio_nfe_status !== 'autorizada') {
      return res.json({ success: false, message: 'A NF-e da fatura ' + (inv.name || odooId) + ' não está autorizada (' + (inv.x_studio_nfe_status || '—') + '). Emita a NF-e antes de gerar o boleto CrediPay.' });
    }

    var parceiro = await lerParceiro(inv.partner_id[0]);
    var buyerTaxId = cnpjParceiro(parceiro);
    if (!buyerTaxId || buyerTaxId.length !== 14) {
      return res.json({ success: false, message: 'CNPJ do cliente (' + (parceiro.name || '') + ') inválido ou ausente — a CrediPay precisa do CNPJ completo (14 dígitos).' });
    }

    // o "comprador" (buyer) da CrediPay é o CLIENTE da AJL — quem paga os
    // boletos; a AJL é o "vendedor" (seller) e recebe o valor adiantado.
    // Cadastro/limite do cliente é pelo portal/gerente (a API não analisa).
    var buyer = await credix.buscarComprador(buyerTaxId);
    if (!buyer) {
      return res.json({ success: false, message: 'Cliente ' + (parceiro.name || buyerTaxId) + ' ainda não tem cadastro/limite aprovado na CrediPay. A CrediPay chama o cliente de "comprador" (buyer) — é o cliente que paga os boletos; a AJL é o "vendedor" e recebe adiantado. Cadastre o cliente no portal/gerente da conta da CrediPay (com análise de limite) e clique Emitir de novo.', credix_code: 'BUYER_NOT_FOUND' });
    }
    if (buyer.frozen) {
      return res.json({ success: false, message: 'Cliente ' + (parceiro.name || buyerTaxId) + ' está com cadastro bloqueado (frozen) na CrediPay — resolva com o gerente da conta antes de emitir.', credix_code: 'BUYER_FROZEN' });
    }

    var contato = contatoInfo(parceiro);
    if (contato.erro) return res.json({ success: false, message: contato.erro });
    var entrega = localEntrega(parceiro);
    if (entrega.erro) return res.json({ success: false, message: entrega.erro });

    // base dos boletos: valor em aberto (se houver pagamento parcial, financia o restante)
    var baseValor = (inv.amount_residual > 0.01 && inv.amount_residual < inv.amount_total - 0.01)
      ? inv.amount_residual : inv.amount_total;
    var parcelas = credix.montarInstallments(forma, credix.centavos(baseValor));

    var linhas = await lerLinhas(inv.invoice_line_ids);
    var items = linhas.slice(0, 100).map(function(l) {
      return {
        productId: (l.product_id && l.product_id[0]) ? String(l.product_id[0]) : 'SEM-CODIGO',
        productName: String(l.name || (l.product_id && l.product_id[1]) || 'Item').slice(0, 120),
        quantity: l.quantity || 1,
        unitPriceCents: credix.centavos(l.price_unit),
      };
    });

    var payload = {
      buyerTaxId: buyerTaxId,
      sellerTaxId: credix.soDigitos((config.credix && config.credix.sellerTaxId) || '22603750000190'),
      externalId: String(inv.name || ('FATURA-' + odooId)),
      metadata: {
        odoo_invoice_id: odooId,
        fatura: inv.name || '',
        forma: forma,
        base_boletos: baseValor === inv.amount_total ? 'total' : 'residual',
        integracao: 'AJL middleware (API-Odoo)',
      },
      installments: parcelas.installments,
      items: items,
      contactInformation: contato,
      shippingLocation: entrega,
      processingMode: (config.credix && config.credix.processingMode) || 'DDF',
    };

    var order = await credix.criarPedido(payload);
    logger.info('[CREDIX] pedido criado fatura ' + odooId + ' -> ' + order.id);
    return res.json({
      success: true,
      order_id: order.id,
      status_credipay: order.displayStatus || order.status,
      status_odoo: credix.mapStatus(order.displayStatus || order.status),
      resumo: credix.resumoPedido(order, '<b>Parcelas:</b> ' + parcelas.cfg.parcelas
        + ' · Base dos boletos: R$ ' + baseValor.toFixed(2).replace('.', ',')),
      boletos_html: credix.boletosHtml(order),
    });
  } catch (e) {
    logger.error('[CREDIX] processar fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null,
      credix_context: e.credixContext || null });
  }
});

// ============================================================
// POST /cancelar — cancela o pedido CrediPay da fatura
// ============================================================
router.post('/cancelar', apiKeyAuth, async function(req, res) {
  var odooId = parseInt((req.body && req.body.odoo_id) || 0, 10);
  if (!odooId) return res.json({ success: false, message: 'odoo_id obrigatório' });
  try {
    var inv = await lerFatura(odooId);
    var orderId = inv.x_studio_credix_order_id;
    if (!orderId) {
      return res.json({ success: false, message: 'Fatura ' + (inv.name || odooId) + ' não tem pedido CrediPay para cancelar.' });
    }
    await credix.cancelarPedido(orderId);
    var order = await credix.obterPedido(orderId);
    logger.info('[CREDIX] pedido cancelado fatura ' + odooId + ' -> ' + orderId);
    return res.json({
      success: true,
      status_credipay: order.displayStatus || order.status,
      status_odoo: 'cancelado',
      resumo: '<b>Pedido CrediPay cancelado:</b> ' + orderId + '<br/>'
        + credix.resumoPedido(order),
    });
  } catch (e) {
    logger.error('[CREDIX] cancelar fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// GET /status/:odooId — consulta pedido/boletos (cron 30 min + manual)
// ============================================================
router.get('/status/:odooId', apiKeyAuth, async function(req, res) {
  var odooId = parseInt(req.params.odooId, 10);
  if (!odooId) return res.json({ success: false, message: 'odooId inválido' });
  try {
    var inv = await lerFatura(odooId);
    var orderId = inv.x_studio_credix_order_id;
    if (!orderId) {
      return res.json({ success: false, message: 'Fatura ' + (inv.name || odooId) + ' não tem pedido CrediPay.' });
    }
    var order = await credix.obterPedido(orderId);
    var st = order.displayStatus || order.status;
    var fees = ((order.invoices && order.invoices[0] && order.invoices[0].fees) || null);
    return res.json({
      success: true,
      order_id: orderId,
      status_credipay: st,
      status_odoo: credix.mapStatus(st),
      boletos_html: credix.boletosHtml(order),
      resumo: credix.resumoPedido(order),
      taxa_efetiva: fees ? Math.round(fees.totalFee * 10000) / 100 : null,
    });
  } catch (e) {
    logger.error('[CREDIX] status fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// GET /ping — teste da chave/ambiente (staging ou produção)
// ============================================================
router.get('/ping', apiKeyAuth, async function(req, res) {
  var cfgOk = !!(config.credix && config.credix.apiKey);
  var saida = {
    success: cfgOk,
    base_url: credix.baseUrl(),
    chave_configurada: cfgOk,
    ambiente: credix.baseUrl().indexOf('pre.') !== -1 ? 'STAGING' : 'PRODUÇÃO',
  };
  if (!cfgOk) {
    saida.message = 'CREDIX_API_KEY não configurada no serviço.';
    return res.json(saida);
  }
  try {
    var buyer = await credix.buscarComprador((config.credix && config.credix.sellerTaxId) || '22603750000190');
    saida.autenticacao = 'OK';
    saida.comprador_proprio = buyer ? buyer.name
      : 'não cadastrado — normal: o "comprador" da CrediPay é o CLIENTE da AJL (AJL é o vendedor)';
    return res.json(saida);
  } catch (e) {
    saida.autenticacao = 'FALHOU';
    saida.message = e.message;
    return res.json(saida);
  }
});

module.exports = router;
