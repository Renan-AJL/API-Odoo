/**
 * routes/credix.js - Boletos CrediPay (Credix) para faturas AJL
 * =================================================================
 * Chamado pelas Server Actions do Odoo (Emitir/Cancelar Boleto Credix)
 * e pelo cron "AJL · Confirmar Baixa CrediPay" (30 min).
 *
 *   POST /api/v1/credix/processar       {odoo_id, forma}   — cria pedido + captura NF
 *   POST /api/v1/credix/consulta-limite {tax_id, refresh, request_id} — Consulta Credix do CONTATO (v1.2.65)
 *   POST /api/v1/credix/capturar        {odoo_id}          — envia/recaptura o XML da NF
 *   POST /api/v1/credix/cancelar        {odoo_id}          — cancel ANTES da NF, refund APÓS
 *   GET  /api/v1/credix/status/:odooId                     — status + auto-capture (cron)
 *   GET  /api/v1/credix/compradores?todos=1                — levantamento de TODOS os compradores (v1.2.82, read-only)
 *   POST /api/v1/credix/webhook                            — webhooks CrediPay (Svix)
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
      'x_studio_nfe_status', 'x_studio_nfe_chave', 'x_studio_credix_order_id', 'x_studio_credix_cancelado',
      'invoice_date'],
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
// v1.2.60 — PRÉ-REQUISITO DE LIMITE (suporte CrediPay 11/12/2026):
// "O POST v2/orders reserva o limite no momento da criação... Só
// ofereçam a CrediPay quando o valor e as condições estiverem
// dentro do que foi aprovado." GET /v2/buyers devolve o limite
// DISPONÍVEL e o prazo máximo aprovado — checamos ANTES de criar
// o pedido para o 4XX nunca acontecer.
// ============================================================
function moeda(cents) {
  return 'R$ ' + ((parseInt(cents, 10) || 0) / 100).toFixed(2).replace('.', ',');
}

function checarComprador(buyer, valorCents, maiorTermDays) {
  var nome = buyer.name || buyer.taxId;
  if (buyer.onboarded === false) {
    return 'Cliente ' + nome + ' ainda NÃO concluiu o onboarding na CrediPay (cadastro incompleto). Peça ao gerente de conta para concluir a análise antes de emitir.';
  }
  if (buyer.inactive) {
    return 'Cliente ' + nome + ' está marcado como INATIVO na CrediPay. Resolva com o gerente de conta antes de emitir.';
  }
  if (buyer.needMoreInfo) {
    return 'Cliente ' + nome + ' precisa complementar informações financeiras na CrediPay' + (buyer.reason ? ' (motivo: ' + buyer.reason + ')' : '') + '. Use o link de documentos do portal / Open Finance e tente de novo depois.';
  }
  if (buyer.frozen) {
    return 'Cliente ' + nome + ' está BLOQUEADO na CrediPay (frozen — parcelas em atraso no grupo econômico). Resolva com o gerente de conta antes de emitir.';
  }
  var disp = parseInt(buyer.availableCreditLimitAmountCents || 0, 10);
  if (disp < valorCents) {
    return 'Limite de crédito CrediPay INSUFICIENTE para ' + nome + ': disponível ' + moeda(disp) + ', pedido ' + moeda(valorCents) + '. Opções: pedir aumento de limite (portal ou POST /v2/credit-limit/increase), reduzir o valor ou a forma de pagamento.';
  }
  var prazo = parseInt(buyer.maxPaymentTermDays || 0, 10);
  if (maiorTermDays && prazo && maiorTermDays > prazo) {
    return 'Prazo da forma de pagamento excede o aprovado para ' + nome + ': a forma exige ' + maiorTermDays + ' dias, o cliente está aprovado até ' + prazo + ' dias. Use uma forma Credix menor (30D/30/60/...) ou peça ampliação de prazo.';
  }
  return null;
}

// ============================================================
// v1.2.60 — XML da NF-e AUTORIZADA para o capture. Fontes, em ordem:
//   1. Anexos XML da própria fatura (o fluxo SEFAZ-direta anexa o
//      nfeProc autorizado como 'NF-e_*.xml' — mesmo caminho da
//      transferência FLN)
//   2. Cofre SIEG (api.sieg.com/api/v1/baixar-xmls) pela chave de 44
// O XML precisa ter protNFe com cStat 100 (autorizada) — a CrediPay
// rejeita rascunho (NFE_PARSE_ERROR / validation.failed).
// ============================================================
function validarXmlNfe(buf) {
  var s = buf.toString('utf-8');
  if (s.indexOf('<protNFe') === -1) return { ok: false, motivo: 'sem protocolo SEFAZ (protNFe)' };
  var m = s.match(/<cStat>\s*(\d+)\s*<\/cStat>/);
  if (!m) return { ok: false, motivo: 'protocolo sem cStat' };
  if (m[1] !== '100') return { ok: false, motivo: 'cStat ' + m[1] + ' (não autorizada)' };
  return { ok: true };
}

async function obterXmlNfeFatura(odooId, chave) {
  var rejeitado = null;
  var atts = [];
  try {
    atts = await odooExec('ir.attachment', 'search_read',
      [[['res_model', '=', 'account.move'], ['res_id', '=', odooId], ['mimetype', '=', 'application/xml']]],
      { fields: ['id', 'name'], order: 'create_date desc', limit: 10 });
  } catch (eAtt) {
    logger.error('[CREDIX] busca de anexos XML falhou fatura ' + odooId + ': ' + eAtt.message);
  }
  if (atts && atts.length) {
    // prioriza o anexo que começa com NF-e_ (nfeProc) sobre outros XMLs
    var ordenados = atts.slice().sort(function(a, b) {
      var pa = (a.name || '').indexOf('NF-e') === 0 ? 0 : 1;
      var pb = (b.name || '').indexOf('NF-e') === 0 ? 0 : 1;
      return pa - pb;
    });
    var dados = await odooExec('ir.attachment', 'read', [ordenados.map(function(a) { return a.id; })],
      { fields: ['id', 'name', 'raw'] });
    for (var i = 0; i < (dados || []).length; i++) {
      var buf = Buffer.from(String((dados[i].raw || '') + ''), 'base64');
      var v = validarXmlNfe(buf);
      if (v.ok) return { xml: buf, origem: 'anexo_odoo', nome: dados[i].name || 'NF-e.xml' };
      if (!rejeitado) rejeitado = { nome: dados[i].name || '?', motivo: v.motivo };
    }
  }
  if (chave && chave.length === 44) {
    try {
      var { baixarXmlsSieg } = require('../services/sieg-api');
      var sacado = await baixarXmlsSieg(7, 500);
      if (sacado && sacado.sucesso && sacado.itens) {
        for (var j = 0; j < sacado.itens.length; j++) {
          var it = sacado.itens[j];
          if (it.chave === chave && it.xml) {
            var buf2 = Buffer.from(String(it.xml), 'utf-8');
            var v2 = validarXmlNfe(buf2);
            if (v2.ok) return { xml: buf2, origem: 'cofre_sieg', nome: 'NF-e ' + chave };
          }
        }
      }
    } catch (eSieg) {
      logger.error('[CREDIX] cofre SIEG falhou fatura ' + odooId + ': ' + eSieg.message);
    }
  }
  var msg = 'XML da NF-e autorizada não encontrado para o capture (anexos da fatura + cofre SIEG dos últimos 7 dias)';
  if (rejeitado) msg += ' — anexo "' + rejeitado.nome + '" rejeitado: ' + rejeitado.motivo;
  throw new Error(msg);
}

// ============================================================
// v1.2.60 — CAPTURA: pedido confirmado (Accepted/WaitingForInvoice)
// → envia o XML da NF-e autorizada → CrediPay valida assíncrono →
// boletos nascem no Captured. Após validation.failed o MESMO pedido
// aceita nova captura (permitirRecusa=true na rota manual).
// ============================================================
var STATUS_CAPTURAVEIS = ['Accepted', 'WaitingForInvoice'];
var STATUS_CAPTURAVEIS_REENVIO = ['Accepted', 'WaitingForInvoice', 'ValidationFailed', 'NfValidationFailed'];

async function capturarFatura(inv, orderAtual, permitirRecusa) {
  var orderId = (orderAtual && orderAtual.id) || inv.x_studio_credix_order_id;
  if (!orderId) throw new Error('Fatura sem pedido CrediPay para capturar.');
  var order = orderAtual || await credix.obterPedido(orderId);
  var st = String(order.displayStatus || order.status || '');
  var permitidos = permitirRecusa ? STATUS_CAPTURAVEIS_REENVIO : STATUS_CAPTURAVEIS;
  if (['Captured', 'PartiallyCaptured'].indexOf(st) !== -1) {
    return { order: order, acao: 'ja_capturado' };
  }
  if (permitidos.indexOf(st) === -1) {
    return { order: order, acao: 'aguardando', status: st };
  }
  var chave = String(inv.x_studio_nfe_chave || '').replace(/\D/g, '');
  var achado = await obterXmlNfeFatura(inv.id, chave);
  await credix.capturarPedido(orderId, achado.xml, 'NFe_' + (inv.name || inv.id) + '.xml');
  logger.info('[CREDIX] capture enviado pedido ' + orderId + ' fatura ' + inv.id + ' (XML ' + achado.origem + ')');
  var orderDepois;
  try { orderDepois = await credix.obterPedido(orderId); } catch (eRe) { orderDepois = null; }
  return { order: orderDepois || order, acao: 'capturado', origem_xml: achado.origem };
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
    // v1.2.86 (blindagem reembolso NF-e 75643/Protenpar 18/12): a CrediPay
    // registra a NF-e no pedido na CRIAÇÃO e NUNCA aceita o mesmo número em
    // outro pedido ("Invoice with the given invoice number already exists" —
    // mesmo depois de reembolso/cancelamento). Reemissão na MESMA fatura, logo,
    // nunca funciona: bloqueia com pedido anterior em QUALQUER estado e orienta
    // emitir NF-e NOVA quando o anterior estiver reembolsado/cancelado.
    if (inv.x_studio_credix_order_id) {
      if (!inv.x_studio_credix_cancelado) {
        return res.json({ success: false, message: 'Esta fatura já tem pedido CrediPay ATIVO (' + inv.x_studio_credix_order_id + '). Cancele-o antes de qualquer outra ação — reemitir sobre pedido ativo cria pedido duplicado.' });
      }
      return res.json({ success: false, message: 'Esta fatura já teve um pedido CrediPay (' + inv.x_studio_credix_order_id + ' — reembolsado/cancelado). A CrediPay NÃO aceita a mesma NF-e em um novo pedido ("Invoice with the given invoice number already exists"). CANCELE esta NF-e e emita uma NOTA NOVA — o boleto CrediPay é gerado na fatura nova.' });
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
    var buyer = await credix.buscarComprador(buyerTaxId);
    if (!buyer) {
      return res.json({ success: false, message: 'Cliente ' + (parceiro.name || buyerTaxId) + ' ainda não tem cadastro/limite aprovado na CrediPay. A CrediPay chama o cliente de "comprador" (buyer) — é o cliente que paga os boletos; a AJL é o "vendedor" e recebe adiantado. Cadastre o cliente no portal/gerente da conta da CrediPay (com análise de limite) e clique Emitir de novo.', credix_code: 'BUYER_NOT_FOUND' });
    }

    // v1.2.60: base dos boletos definida ANTES das parcelas — a checagem de
    // limite/prazo do comprador (pré-requisito do POST /v2/orders) usa este valor
    var baseValor = (inv.amount_residual > 0.01 && inv.amount_residual < inv.amount_total - 0.01)
      ? inv.amount_residual : inv.amount_total;

    // v1.2.79 — VENCIMENTOS PERSONALIZÁVEIS (demanda AJL 17/12/2026): os boletos
    // CrediPay nascem hoje com emissão da NF + prazos da forma (termDays). A doc
    // oficial (POST /v2/orders -> InstallmentsDto) aceita maturityDate por
    // parcela — a MESMA fonte das parcelas editáveis do boleto Itaú
    // (x_fatura.parcela, demanda 22/10/2026) passa a mandar nas datas.
    // Contagem diferente da forma ou data inválida -> segue termDays (nada muda).
    var parcelasCfg = null;
    try {
      var invCfg = await odooExec('account.move', 'read', [[inv.id]],
        { fields: ['x_studio_parcela_ids'] });
      var parcIds = (invCfg && invCfg[0] && invCfg[0].x_studio_parcela_ids) || [];
      if (parcIds.length) {
        var parcRecs = await odooExec('x_fatura.parcela', 'read', [parcIds],
          { fields: ['x_numero', 'x_data', 'x_valor'] });
        parcelasCfg = (parcRecs || []).map(function(p) {
          return { numero: p.x_numero, data: String(p.x_data || '').slice(0, 10),
            valor: parseFloat(p.x_valor) || 0 };
        }).filter(function(p) { return p.data; });
      }
    } catch (eCfg) {
      logger.warn('[CREDIX] parcelas configuradas não lidas (segue prazos da forma): ' + eCfg.message);
      parcelasCfg = null;
    }
    var parcelas = credix.montarInstallmentsComDatas(forma, credix.centavos(baseValor), parcelasCfg);
    // prazo efetivo p/ checagem do comprador: com datas personalizadas usa a
    // diferença até a maior data (aprox. do que a CrediPay valida); senão os
    // termDays da forma (como antes).
    var maiorTerm = Math.max.apply(null, parcelas.cfg.termDays);
    if (parcelas.datas && parcelas.datas.length) {
      var baseInv = String(inv.invoice_date || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(baseInv)) {
        var tBase = new Date(baseInv + 'T12:00:00Z').getTime();
        var termDatas = 0;
        for (var md = 0; md < parcelas.datas.length; md++) {
          var tD = new Date(parcelas.datas[md] + 'T12:00:00Z').getTime();
          termDatas = Math.max(termDatas, Math.round((tD - tBase) / 86400000));
        }
        if (termDatas > 0) maiorTerm = termDatas;
      }
    }
    // Pré-requisito do suporte: o POST /v2/orders reserva o limite — checar o
    // limite DISPONÍVEL e o prazo aprovado ANTES, para o 4XX nunca acontecer
    var bloqueio = checarComprador(buyer, credix.centavos(baseValor), maiorTerm);
    if (bloqueio) {
      return res.json({ success: false, message: bloqueio, credix_code: 'BUYER_LIMITE_PRAZO' });
    }

    var contato = contatoInfo(parceiro);
    if (contato.erro) return res.json({ success: false, message: contato.erro });
    var entrega = localEntrega(parceiro);
    if (entrega.erro) return res.json({ success: false, message: entrega.erro });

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

    var order = null;
    var fallbackDatas = null;
    try {
      order = await credix.criarPedido(payload);
    } catch (e1) {
      // v1.2.79 — fail-safe: se a CrediPay recusar o plano com maturityDate
      // (esquema/limites de prazo), refaz com os termDays da forma — o fluxo
      // de hoje NUNCA deixa de funcionar por causa da personalização.
      var code1 = String(e1.credixCode || '');
      var usouDatas = !!(parcelas.datas && parcelas.datas.length);
      var relacionado = usouDatas && /INSTALLMENT|MATURITY|PAYMENT_TERM|AGGREGATE|VALIDATION/.test(code1);
      if (!relacionado) throw e1;
      logger.error('[CREDIX] datas personalizadas recusadas (' + code1 + ') — tentando prazos da forma: ' + e1.message);
      payload.installments = credix.montarInstallments(forma, credix.centavos(baseValor)).installments;
      order = await credix.criarPedido(payload);
      fallbackDatas = { code: code1, motivo: e1.message };
    }
    logger.info('[CREDIX] pedido criado fatura ' + odooId + ' -> ' + order.id + ' status ' + (order.displayStatus || order.status));

    // v1.2.60 — se o pedido JÁ nasceu confirmado (Accepted/WaitingForInvoice),
    // captura o XML da NF-e autorizada IMEDIATAMENTE: é o envio da NF que faz
    // os boletos nascerem (order.captured). Se nasceu Created (televendas),
    // o cliente confirma por e-mail e o ciclo automático de 30 min captura.
    var captura = null;
    try {
      captura = await capturarFatura(inv, order, false);
      if (captura && captura.order) order = captura.order;
    } catch (eCap) {
      logger.error('[CREDIX] capture imediato falhou fatura ' + odooId + ': ' + eCap.message);
      captura = { acao: 'erro', erro: eCap.message };
    }
    var stFinal = String(order.displayStatus || order.status || '');
    var feesProc = ((order.invoices && order.invoices[0] && order.invoices[0].fees) || null);
    var extra = '<b>Parcelas:</b> ' + parcelas.cfg.parcelas
      + ' · Base dos boletos: R$ ' + baseValor.toFixed(2).replace('.', ',');
    // v1.2.79 — mostra no chatter EXATAMENTE o que foi enviado à CrediPay
    if (parcelas.datas && parcelas.datas.length) {
      var datasFmt = [];
      for (var vd = 0; vd < parcelas.installments.length; vd++) {
        datasFmt.push((vd + 1) + '/' + parcelas.installments.length + ' — '
          + moeda(parcelas.installments[vd].faceValueCents) + ' — '
          + parcelas.datas[vd].split('-').reverse().join('/'));
      }
      extra += '<br/><b>Vencimentos personalizados enviados à CrediPay:</b> ' + datasFmt.join(' | ');
    }
    if (fallbackDatas) {
      extra += '<br/><b style="color:#b45309">Datas personalizadas RECUSADAS pela CrediPay ('
        + fallbackDatas.code + ') — pedido criado com os prazos padrão da forma. Motivo: ' + fallbackDatas.motivo + '</b>';
    }
    if (parcelas.motivo) {
      extra += '<br/><i>Vencimentos da aba de parcelas ignorados: ' + parcelas.motivo + '</i>';
    }
    if (captura && captura.acao === 'capturado') {
      extra += '<br/><b>NF-e ENVIADA à CrediPay</b> (capture — XML ' + captura.origem_xml + '). Boletos nascem após a validação (order.captured).';
    } else if (captura && captura.acao === 'erro') {
      extra += '<br/><b>Captura da NF-e falhou:</b> ' + captura.erro + ' — o ciclo automático de 30 min vai tentar de novo.';
    } else if (captura && captura.acao === 'aguardando') {
      extra += '<br/>Pedido aguardando ACEITE do cliente na CrediPay (e-mail enviado a ele) — NF-e será capturada automaticamente quando aceitar.';
    }
    // v1.2.73 — a rota REGISTRA o pedido na fatura ela própria. Antes só o botão
    // SA gravava; chamada direta (curl/Integração) criava pedido capturado sem
    // registro na fatura e o próximo clique criava DUPLICADO — a CrediPay recusou
    // o 2º capture com "Invoice with the given invoice number already exists"
    // (5ee1be2d, fatura 00075491, 16/12). Registro direto evita isso de vez.
    try {
      await odooExec('account.move', 'write', [[inv.id], {
        x_studio_credix_order_id: order.id,
        x_studio_credix_status: credix.mapStatus(stFinal),
        x_studio_credix_cancelado: false,
        x_studio_credix_boletos_html: credix.boletosHtml(order),
      }]);
      await odooExec('account.move', 'message_post', [[inv.id]], {
        body: '<b>PEDIDO CREDIPAY REGISTRADO NA FATURA</b> (middleware v1.2.73)<br/>'
          + credix.resumoPedido(order, extra)
          + '<br/>Campos da aba CrediPay gravados pelo próprio middleware — qualquer origem de chamada (botão, API ou cron) deixa o registro consistente.',
        message_type: 'comment', subtype_xmlid: 'mail.mt_note',
      });
    } catch (eReg) {
      logger.error('[CREDIX] registrar pedido na fatura ' + odooId + ': ' + eReg.message);
    }
    // v1.2.74 — PDF dos boletos como ARQUIVO anexo (padrão, demanda do Marcus 16/12).
    // Só faz algo quando o pedido já tem repayments com pdfUrl (pedido capturado
    // com boletos nascidos — ex.: chamada direta repetida ou cron); idempotente.
    try {
      var anexos = await credix.anexarBoletosPdf(odooExec, { id: inv.id, name: inv.name }, order);
      if (anexos && anexos.length) {
        logger.info('[CREDIX] anexos boleto fatura ' + odooId + ': ' + JSON.stringify(anexos));
      }
    } catch (eAn) {
      logger.error('[CREDIX] anexar PDFs boletos fatura ' + odooId + ': ' + eAn.message);
    }
    // v1.2.80 — LIMITE DISPONÍVEL fresco no contato: o POST /v2/orders RESERVA
    // o limite na CrediPay e nada atualizava o parceiro (LUCOL 18/12/2026:
    // gravado 162.948 = aprovado, real 160.068 após o 1º pedido reservar 2.880).
    // Falha aqui nunca derruba a emissão (helper já engole erro internamente).
    try {
      var limProc = await credix.atualizarLimitesParceiro(odooExec, buyerTaxId,
        'criação do pedido CrediPay ' + order.id);
      if (limProc && limProc.mudou) {
        logger.info('[CREDIX] limite parceiro atualizado (fatura ' + odooId + '): ' + JSON.stringify(limProc.resumo || {}));
      }
    } catch (eLim) {
      logger.error('[CREDIX] atualizar limite parceiro (processar) fatura ' + odooId + ': ' + eLim.message);
    }
    return res.json({
      success: true,
      order_id: order.id,
      status_credipay: stFinal,
      status_odoo: credix.mapStatus(stFinal),
      taxa_efetiva: feesProc ? Math.round(feesProc.totalFee * 10000) / 100 : null,
      vencimentos_personalizados: !!(parcelas.datas && parcelas.datas.length),
      vencimentos: parcelas.datas || null,
      fallback_datas: fallbackDatas || null,
      resumo: credix.resumoPedido(order, extra),
      boletos_html: credix.boletosHtml(order),
      mensagem_operacional: credix.mensagemOperacional(stFinal),
      credix_capture: captura,
    });
  } catch (e) {
    logger.error('[CREDIX] processar fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null,
      credix_context: e.credixContext || null });
  }
});

// ============================================================
// POST /cancelar — antes da NF: CANCEL; após a captura: REEMBOLSO
// (o SA no Odoo já documenta "decide o middleware" — agora decide)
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
    var order = await credix.obterPedido(orderId);
    var st = String(order.displayStatus || order.status || '');
    // v1.2.86 (blindagem): pedido já em estado terminal não recebe segunda
    // chamada de cancelamento/reembolso — evita duplo reembolso por clique
    // repetido ou reprocessamento automático.
    if (['Refunded', 'RefundInProgress', 'Cancelled', 'Canceled', 'NfValidationFailed', 'Failed', 'Rejected', 'Expired'].indexOf(st) !== -1) {
      return res.json({ success: false, message: 'O pedido CrediPay ' + orderId + ' da fatura ' + (inv.name || odooId) + ' já está em ' + st + ' — nada a cancelar/reembolsar.' });
    }
    var acaoUsada;
    if (['Captured', 'PartiallyCaptured'].indexOf(st) !== -1) {
      // já capturado: cancel não é permitido — a volta é REEMBOLSO integral
      var valorReemb = parseInt(order.totalAmountCents || 0, 10);
      await credix.reembolsarPedido(orderId, valorReemb);
      acaoUsada = 'reembolso';
      logger.info('[CREDIX] reembolso pedido ' + orderId + ' fatura ' + odooId + ' (' + valorReemb + ' cents)');
    } else {
      await credix.cancelarPedido(orderId);
      acaoUsada = 'cancelamento';
      logger.info('[CREDIX] pedido cancelado fatura ' + odooId + ' -> ' + orderId);
    }
    order = await credix.obterPedido(orderId);
    var stDepois = String(order.displayStatus || order.status || '');
    // v1.2.73 — registra o cancelamento/reembolso na fatura também quando a
    // chamada é direta (mesmo buraco do /processar: sem o flag, o Emitir
    // recriaria pedido sobre pedido cancelado).
    try {
      await odooExec('account.move', 'write', [[inv.id], {
        x_studio_credix_cancelado: true,
        x_studio_credix_status: acaoUsada === 'reembolso' ? credix.mapStatus(stDepois) : 'cancelado',
      }]);
    } catch (eReg) {
      logger.error('[CREDIX] registrar cancelamento fatura ' + odooId + ': ' + eReg.message);
    }
    // v1.2.80 — cancelamento/reembolso LIBERA o limite reservado: refresca
    // o limite disponível do contato (mesma fonte da Consulta Credix).
    try {
      var parcCan = await odooExec('res.partner', 'read', [[inv.partner_id[0]]], { fields: ['vat'] });
      var limCan = await credix.atualizarLimitesParceiro(odooExec,
        (parcCan && parcCan[0] && parcCan[0].vat) || '',
        (acaoUsada === 'reembolso' ? 'reembolso do pedido ' : 'cancelamento do pedido ') + orderId);
      if (limCan && limCan.mudou) {
        logger.info('[CREDIX] limite parceiro atualizado após ' + acaoUsada + ' (fatura ' + odooId + ')');
      }
    } catch (eLim) {
      logger.error('[CREDIX] atualizar limite após ' + acaoUsada + ' fatura ' + odooId + ': ' + eLim.message);
    }
    return res.json({
      success: true,
      acao: acaoUsada,
      status_credipay: stDepois,
      status_odoo: acaoUsada === 'reembolso' ? (credix.mapStatus(stDepois) === 'capturado' ? 'reembolso_total' : credix.mapStatus(stDepois)) : 'cancelado',
      resumo: '<b>Pedido CrediPay ' + (acaoUsada === 'reembolso' ? 'REEMBOLSO integral solicitado' : 'cancelado') + ':</b> ' + orderId + '<br/>'
        + credix.resumoPedido(order, acaoUsada === 'reembolso' ? 'O valor volta conforme as regras da CrediPay (verificar com o gerente se já houve desembolso).' : ''),
    });
  } catch (e) {
    logger.error('[CREDIX] cancelar fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// POST /capturar (v1.2.60) — envia/recaptura o XML da NF-e do pedido
// já criado: uso manual após corrigir uma order.validation.failed,
// ou quando o capture imediato do /processar não conseguiu rodar.
// ============================================================
router.post('/capturar', apiKeyAuth, async function(req, res) {
  var odooId = parseInt((req.body && req.body.odoo_id) || 0, 10);
  if (!odooId) return res.json({ success: false, message: 'odoo_id obrigatório' });
  try {
    var inv = await lerFatura(odooId);
    if (!inv.x_studio_credix_order_id) {
      return res.json({ success: false, message: 'Fatura ' + (inv.name || odooId) + ' não tem pedido CrediPay — clique Emitir Boleto Credix primeiro.' });
    }
    if (inv.x_studio_nfe_status !== 'autorizada') {
      return res.json({ success: false, message: 'A NF-e da fatura ' + (inv.name || odooId) + ' não está autorizada (' + (inv.x_studio_nfe_status || '—') + ').' });
    }
    var captura = await capturarFatura(inv, null, true); // manual: aceita reenvio após validation.failed
    var order = captura.order;
    var st = String(order.displayStatus || order.status || '');
    var extra = '';
    if (captura.acao === 'capturado') {
      extra = '<b>NF-e enviada à CrediPay</b> (capture — XML ' + captura.origem_xml + '). Boletos nascem após a validação (order.captured).';
    } else if (captura.acao === 'ja_capturado') {
      extra = 'Pedido já está Captured — boletos já gerados.';
    } else if (captura.acao === 'aguardando') {
      extra = 'Pedido em <b>' + captura.status + '</b> — o capture é liberado quando o cliente aceitar (Accepted).';
    }
    return res.json({
      success: true,
      order_id: order.id,
      acao: captura.acao,
      status_credipay: st,
      status_odoo: credix.mapStatus(st),
      resumo: credix.resumoPedido(order, extra),
      boletos_html: credix.boletosHtml(order),
      mensagem_operacional: credix.mensagemOperacional(st),
      credix_capture: captura,
    });
  } catch (e) {
    logger.error('[CREDIX] capturar fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// GET /status/:odooId — consulta pedido/boletos (cron 30 min + manual)
// v1.2.60: SE o pedido já foi confirmado (Accepted/WaitingForInvoice)
// e a NF-e está autorizada, envia o XML (capture) na própria consulta —
// é isso que faz o cron de 30 min ser completamente automático:
// cliente aceita → próxima varredura captura a NF → boletos nascem.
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
    var st = String(order.displayStatus || order.status || '');
    var captura = null;
    if (STATUS_CAPTURAVEIS.indexOf(st) !== -1 && inv.x_studio_nfe_status === 'autorizada') {
      try {
        captura = await capturarFatura(inv, order, false);
        if (captura && captura.order) order = captura.order;
        st = String(order.displayStatus || order.status || '');
        logger.info('[CREDIX] auto-capture no /status fatura ' + odooId + ': ' + captura.acao);
      } catch (eCap) {
        logger.error('[CREDIX] auto-capture falhou fatura ' + odooId + ': ' + eCap.message);
        captura = { acao: 'erro', erro: eCap.message };
      }
    }
    var fees = ((order.invoices && order.invoices[0] && order.invoices[0].fees) || null);
    var errosPedido = (order.errors || []).map(function(e) {
      return (e && (e.message || e.error || e.code || e.errorCode)) || String(e);
    });
    var extra = '';
    if (captura && captura.acao === 'capturado') {
      extra = '<b>NF-e capturada automaticamente</b> (XML ' + captura.origem_xml + ') — boletos nascem após a validação.';
    } else if (captura && captura.acao === 'erro') {
      extra = '<b>Captura da NF-e falhou:</b> ' + captura.erro;
    }
    // v1.2.77 (17/12/2026 — fatura 00075531): o /status também ANEXA os PDFs dos
    // boletos (padrão v1.2.74). Gap real: pedido capturado às 20:00 com o deploy
    // ainda em 1.2.73 (/processar sem anexo) e o webhook order.captured perdido
    // (redeploy) → o cron de 30 min sincronizava status/boletos_html mas NUNCA
    // anexava os PDFs. Agora a varredura de 30 min é a auto-cura completa:
    // quando o pedido vem Captured com repayments, baixa e anexa (idempotente
    // por nome — chamadas repetidas não duplicam; sem repayments não faz nada).
    var anexosPdf = [];
    try {
      anexosPdf = await credix.anexarBoletosPdf(odooExec, { id: inv.id, name: inv.name }, order) || [];
      if (anexosPdf.length) {
        logger.info('[CREDIX] anexos boleto via /status fatura ' + odooId + ': ' + JSON.stringify(anexosPdf));
      }
    } catch (eAn) {
      logger.error('[CREDIX] anexar PDFs via /status fatura ' + odooId + ' (segue resposta): ' + eAn.message);
    }
    // v1.2.80 — auto-cura do LIMITE DISPONÍVEL no contato a cada varredura de
    // 30 min: a reserva/liberação acontece na CrediPay (pedido/cancel/refund e
    // pagamento dos boletos) e o parceiro precisa refletir sem clique humano
    // (LUCOL: disponível gravado desatualizado após o 1º pedido).
    try {
      if (inv.partner_id && inv.partner_id[0]) {
        var parcSt = await odooExec('res.partner', 'read', [[inv.partner_id[0]]], { fields: ['vat'] });
        var limSt = await credix.atualizarLimitesParceiro(odooExec,
          (parcSt && parcSt[0] && parcSt[0].vat) || '',
          'sincronização automática (cron CrediX)');
        if (limSt && limSt.mudou) {
          logger.info('[CREDIX] limite parceiro atualizado via /status fatura ' + odooId);
        }
      }
    } catch (eLim) {
      logger.error('[CREDIX] atualizar limite via /status fatura ' + odooId + ' (segue resposta): ' + eLim.message);
    }
    return res.json({
      success: true,
      order_id: orderId,
      status_credipay: st,
      status_odoo: credix.mapStatus(st),
      boletos_html: credix.boletosHtml(order),
      resumo: credix.resumoPedido(order, extra),
      mensagem_operacional: credix.mensagemOperacional(st),
      taxa_efetiva: fees ? Math.round(fees.totalFee * 10000) / 100 : null,
      credix_capture: captura,
      anexos_pdf: anexosPdf,
      credix_order: {
        id: order.id, status: order.status, displayStatus: order.displayStatus,
        errors: errosPedido,
        invoices_n: (order.invoices || []).length,
        created_at: order.createdAt,
        external_id: order.externalId || null,
      },
    });
  } catch (e) {
    logger.error('[CREDIX] status fatura ' + odooId + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// GET /pedido/:orderId — JSON cru do pedido CrediPay (diagnóstico):
// order.errors[] detalhado após NfValidationFailed, invoices, boletos.
// v1.2.72 — audita qualquer pedido sem precisar da fatura no Odoo
// (ex.: pedidos duplicados por duplo clique no botão Emitir).
// ============================================================
router.get('/pedido/:orderId', apiKeyAuth, async function(req, res) {
  var orderId = String(req.params.orderId || '').trim();
  if (!orderId) return res.json({ success: false, message: 'orderId obrigatório' });
  try {
    var order = await credix.obterPedido(orderId);
    var erros = (order.errors || []).map(function(e) {
      return (e && (e.message || e.error || e.code || e.errorCode)) || String(e);
    });
    return res.json({ success: true, order: order, errors: erros,
      boletos_html: credix.boletosHtml(order), resumo: credix.resumoPedido(order, '') });
  } catch (e) {
    logger.error('[CREDIX] pedido ' + orderId + ': ' + e.message);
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

// ============================================================
// GET /webhook-dashboard — URL + token do painel de Webhooks (Svix)
// A CrediPay gera a sessão via GET /v2/webhooks/session; válida 7 dias.
// Usada para registrar/gerenciar o endpoint que recebe os eventos.
// ============================================================
router.get('/webhook-dashboard', apiKeyAuth, async function(req, res) {
  try {
    var sessao = await credix.obterSessaoWebhooks();
    if (!sessao || !sessao.url) {
      return res.json({ success: false, message: 'CrediPay não retornou url de sessão', resposta: sessao });
    }
    return res.json({ success: true, url: sessao.url, token: sessao.token, validade: '7 dias' });
  } catch (e) {
    logger.error('[CREDIX] webhook-dashboard: ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// POST /consulta-limite — CONSULTA CREDIX DO CONTATO (v1.2.65)
// Chamado pela SA "AJL · Consulta Credix" (res.partner) e pelo botão
// "Atualizar Credix" (refresh). Fluxo da doc oficial "Criação de compradores":
//   1. GET /v2/buyers?taxId= — comprador já cadastrado? devolve limites
//   2. 404 (BUYER_NOT_FOUND_ERROR) → POST /v2/credit-limit/request
//   3. Poll GET /v2/credit-limit/request/:id — análise ASSÍNCRONA (mediana
//      2 min): o que não terminar aqui chega pelo webhook
//      credit-limit.underwrite.finished (tratado no credix-webhook.js)
// Body: { tax_id, refresh (bool), request_id (análise pendente a consultar) }
// ============================================================
function esperar(ms) {
  return new Promise(function(ok) { setTimeout(ok, ms); });
}

// v1.2.83 — ESCOPO DE ANÁLISE VIA API pendente na conta CrediPay da AJL
// (demanda 18/12/2026 — CNPJ 04.211.209/0001-55 / HW EMPREITEIRA: o POST
// /v2/credit-limit/request devolve "HTTP 403: You cannot consume this service"
// enquanto o escopo de análise não for habilitado pela CrediPay — pedido em
// aberto no suporte-credpay@credpay.com). O 403 NÃO é falha do fluxo: é o
// estado atual da conta. Antes estourava success=false e a SA mostrava
// "Operação inválida" bloqueando o operador; agora vira RESPOSTA OPERACIONAL
// (success=true, resultado='nao_cadastrado', escopo_analise_bloqueado=true)
// com a orientação padrão: cadastrar o comprador no PORTAL DE PRODUÇÃO e
// clicar ATUALIZAR CREDOX (que passa a funcionar inclusive sem consulta
// prévia — guarda removida na SA do Odoo). Padrão para TODOS os CNPJs
// enquanto o escopo não for liberado.
function eErroEscopoAnalise(e) {
  var msg = String((e && e.message) || '');
  var status = (e && (e.httpStatus || e.credixCode)) || '';
  return /403/i.test(String(status)) || /cannot consume this service/i.test(msg);
}

function respostaEscopoBloqueado(saida, fmt) {
  saida.resultado = 'nao_cadastrado';
  saida.status_credipay = 'escopo_analise_bloqueado';
  saida.escopo_analise_bloqueado = true;
  saida.request_id = null; // v1.2.85: limpa id morto/staging guardado no contato
  saida.mensagem = '<b>ANÁLISE DE CRÉDITO VIA API INDISPONÍVEL</b> — o escopo de análise ainda não está habilitado na conta CrediPay da AJL (pendência em aberto com o suporte CrediPay).<br/>'
    + 'O comprador <b>' + fmt + '</b> não está cadastrado na CrediPay <b>PRODUÇÃO</b>.<br/>'
    + '<b>O que fazer:</b><br/>'
    + '1. No PORTAL DE PRODUÇÃO da CrediPay (credipay.credix.finance), aba <b>Compradores</b> → <b>Novo comprador</b> → informe CNPJ, nome e limite esperado (a análise roda pelo portal).<br/>'
    + '2. Assim que o comprador aparecer, clique <b>ATUALIZAR CREDOX</b> aqui — o sistema grava os limites reais automaticamente neste contato.<br/>'
    + '<i>Atenção: cadastro feito no portal de TESTES (staging) NÃO aparece aqui — confira se você está no portal de produção antes de cadastrar.</i>';
  return saida;
}

// Faz polling do status da análise até sair de Created/Pending ou esgotar maxMs
async function aguardarAnalise(requestId, maxMs) {
  var inicio = Date.now();
  var ultima = null;
  while (Date.now() - inicio < maxMs) {
    await esperar(8000);
    ultima = await credix.consultarAnaliseCredito(requestId);
    var st = String((ultima && ultima.status) || '');
    if (st !== 'Created' && st !== 'Pending') return ultima;
  }
  return ultima;
}

function msgResultado(resultado, resumo, extra) {
  if (resultado === 'cadastrado') {
    return 'Cliente JÁ CADASTRADO na CrediPay (comprador).<br/>'
      + 'Limite aprovado: <b>' + (resumo ? resumo.limite_aprovado.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '—') + '</b>'
      + ' · Disponível: <b>' + (resumo ? resumo.limite_disponivel.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '—') + '</b>'
      + ' · Prazo máx.: ' + ((resumo && resumo.prazo_dias) || 0) + ' dias';
  }
  if (resultado === 'aprovado') {
    return 'ANÁLISE CONCLUÍDA — cliente APROVADO na CrediPay.<br/>'
      + 'Limite aprovado: <b>' + (resumo ? resumo.limite_aprovado.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '—') + '</b>'
      + ' · Disponível: <b>' + (resumo ? resumo.limite_disponivel.toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '—') + '</b>'
      + ' · Prazo máx.: ' + ((resumo && resumo.prazo_dias) || 0) + ' dias';
  }
  if (resultado === 'em_analise') {
    return 'ANÁLISE EM ANDAMENTO na CrediPay (ID ' + ((extra && extra.request_id) || '—') + ').<br/>'
      + 'Mediana de ~2 min. O resultado chega AUTOMATICAMENTE neste contato quando a CrediPay responder; '
      + 'se preferir, clique Atualizar Credix em alguns minutos.';
  }
  if (resultado === 'nao_elegivel') {
    return 'NÃO ELEGÍVEL na CrediPay — o comprador não atende aos critérios atuais de crédito.<br/>'
      + 'Limite aprovado: <b>R$ 0,00</b> — nenhum boleto CrediPay pode ser emitido para este cliente agora.<br/>'
      + 'Para aprimorar a análise: no PAINEL da CrediPay (aba Compradores) use <b>Enviar documentos</b> ou <b>Open Finance</b> '
      + '(Copiar link / Abrir página). Quando a CrediPay reavaliar, clique <b>Atualizar Credix</b> para trazer o resultado real.';
  }
  if (resultado === 'recusado') {
    return 'ANÁLISE RECUSADA pela CrediPay.<br/>Motivo: ' + ((extra && extra.motivo) || '—')
      + '<br/>A CrediPay NÃO permite nova tentativa automática para CNPJs recusados.';
  }
  if (resultado === 'falha') {
    return 'FALHA no processamento da análise pela CrediPay.<br/>Motivo: ' + ((extra && extra.motivo) || '—')
      + (extra && extra.retry_after ? '<br/>Nova tentativa sugerida após: ' + extra.retry_after : '<br/>Nova tentativa sugerida após 24h.');
  }
  return (extra && extra.mensagem) || 'Cliente não encontrado na CrediPay.';
}

router.post('/consulta-limite', apiKeyAuth, async function(req, res) {
  var body = req.body || {};
  var taxId = credix.soDigitos(body.tax_id);
  var refresh = !!body.refresh;
  var requestId = String(body.request_id || '').trim();
  if (taxId.length !== 14) {
    return res.json({ success: false, message: 'CNPJ do cliente inválido ou ausente — a CrediPay analisa crédito pelo CNPJ completo (14 dígitos).' });
  }
  var fmt = taxId.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  try {
    var saida = { success: true, tax_id: taxId, cnpj_fmt: fmt,
      // v1.2.71 (regra do Marcus): o Odoo só grava limites/status quando a
      // resposta vem de PRODUÇÃO — staging é ambiente de TESTES e nunca
      // representa o crédito real do comprador.
      ambiente: (credix.baseUrl().indexOf('pre.') !== -1 ? 'STAGING' : 'PRODUCAO') };
    var buyer = await credix.buscarComprador(taxId);
    var resultado;
    var motivo = null;
    var retryAfter = null;
    var statusCredipay = null;

    if (buyer) {
      // comprador já existe: limites frescos, sem análise
      resultado = buyer.frozen ? 'bloqueado' : 'cadastrado';
      statusCredipay = 'buyer cadastrado';
    } else if (refresh) {
      // Atualizar: não cria análise nova — consulta a pendente, se houver
      if (!requestId) {
        resultado = 'nao_cadastrado';
      } else {
        saida.request_id = requestId;
        var anal = null;
        try {
          anal = await aguardarAnalise(requestId, 45000);
        } catch (eAnalise) {
          if (eErroEscopoAnalise(eAnalise)) {
            logger.info('[CREDIX] consulta-limite ' + fmt + ' -> escopo de análise bloqueado (403) na consulta da análise — resposta operacional');
            return res.json(respostaEscopoBloqueado(saida, fmt));
          }
          // v1.2.85: request_id que não existe NESTE ambiente (ex.: id de
          // staging guardado no contato antes da troca de chave) -> resposta
          // operacional em vez de erro 404 confuso: o botão Consulta reenvia.
          var st404 = String(eAnalise.httpStatus || '');
          if (st404 === '404' || /not found/i.test(String(eAnalise.message || ''))) {
            logger.info('[CREDIX] consulta-limite ' + fmt + ' -> análise ' + requestId + ' inexistente neste ambiente — resposta operacional');
            saida.resultado = 'nao_cadastrado';
            saida.status_credipay = 'analise_inexistente';
            saida.request_id = null;
            saida.analise_inexistente = true;
            saida.mensagem = 'A análise armazenada neste contato (ID ' + requestId + ') NÃO EXISTE na CrediPay '
              + saida.ambiente + ' — ela nasceu em outro ambiente (antes da troca para produção).<br/>'
              + '<b>Clique CONSULTA CREDIX</b> para reenviar a solicitação e depois <b>ATUALIZAR CREDOX</b> (1–2 min) para trazer o resultado.';
            return res.json(saida);
          }
          throw eAnalise;
        }
        statusCredipay = String((anal && anal.status) || '—');
        if (statusCredipay === 'Finished') {
          buyer = await credix.buscarComprador(taxId);
          resultado = buyer ? 'aprovado' : 'falha';
          if (!buyer) motivo = 'Análise concluída mas o comprador ainda não retorna na consulta (aguarde alguns minutos).';
        } else if (statusCredipay === 'Rejected') {
          resultado = 'recusado';
          motivo = (anal && anal.reason) || '—';
        } else if (statusCredipay === 'Failed') {
          resultado = 'falha';
          motivo = (anal && anal.reason) || '—';
          retryAfter = (anal && (anal.retry_after || anal.retryAfter)) || null;
        } else {
          resultado = 'em_analise';
        }
      }
    } else {
      // v1.2.70 (regra do Marcus): Consulta Credix SÓ ENVIA a solicitação de
      // análise — sem espera longa aqui. O resultado real (elegível ou não +
      // valor aprovado) é trazido pelo botão ATUALIZAR CREDIX (1–2 min).
      // Nenhum limite é gravado nesta etapa.
      // v1.2.83: 403 de escopo pendente -> resposta OPERACIONAL (sem erro
      // bloqueante no Odoo) — o contato fica marcado como consultado e a
      // ATUALIZAR CREDOX passa a ser o caminho padrão após o cadastro no portal.
      var req1 = null;
      try {
        req1 = await credix.solicitarAnaliseCredito(taxId);
      } catch (eAnalise) {
        if (eErroEscopoAnalise(eAnalise)) {
          logger.info('[CREDIX] consulta-limite ' + fmt + ' -> escopo de análise bloqueado (403) — resposta operacional');
          return res.json(respostaEscopoBloqueado(saida, fmt));
        }
        throw eAnalise;
      }
      requestId = String((req1 && req1.id) || '');
      saida.request_id = requestId;
      statusCredipay = String((req1 && req1.status) || 'Pending');
      if (statusCredipay === 'Finished') {
        buyer = await credix.buscarComprador(taxId);
        resultado = buyer ? 'aprovado' : 'falha';
        if (!buyer) motivo = 'Análise concluída mas o comprador ainda não retorna na consulta (aguarde alguns minutos).';
      } else if (statusCredipay === 'Rejected') {
        resultado = 'recusado';
        motivo = (req1 && req1.reason) || '—';
      } else if (statusCredipay === 'Failed') {
        resultado = 'falha';
        motivo = (req1 && req1.reason) || '—';
        retryAfter = (req1 && (req1.retry_after || req1.retryAfter)) || null;
      } else {
        resultado = 'em_analise';
      }
    }

    // v1.2.70: comprador existe mas NÃO ELEGÍVEL — espelho do painel CrediPay
    // ("Não elegível — não atende aos critérios atuais de crédito", limite R$ 0,00).
    // Só faz sentido quando há resposta real da CrediPay (não sobrescreve recusado/falha).
    if (buyer && !buyer.frozen && buyer.eligible === false && resultado !== 'recusado' && resultado !== 'falha') {
      resultado = 'nao_elegivel';
      motivo = buyer.reason || 'O comprador não atende aos critérios atuais de crédito.';
    }

    var resumo = credix.resumoComprador(buyer);
    saida.resultado = resultado;
    saida.status_credipay = statusCredipay;
    saida.motivo = motivo;
    saida.retry_after = retryAfter;
    saida.comprador = resumo;
    if (resumo) {
      saida.limite_aprovado = resumo.limite_aprovado;
      saida.limite_disponivel = resumo.limite_disponivel;
      saida.prazo_dias = resumo.prazo_dias;
      saida.elegivel = resumo.elegivel;
      saida.onboarded = resumo.onboarded;
      saida.frozen = resumo.frozen;
      saida.buyer_id = resumo.buyer_id;
      saida.nome = resumo.nome;
    }
    // v1.2.80 — comprador existe = limites frescos na mão: grava no contato
    // aqui também (antes só os botões do Odoo gravavam; chamada direta ficava
    // sem gravar e o parceiro podia seguir com valor velho). O helper já aplica
    // a regra v1.2.71 (STAGING nunca grava) e só escreve quando muda.
    if (buyer && resumo) {
      saida.limite_parceiro = await credix.atualizarLimitesParceiro(odooExec, taxId,
        (refresh ? 'atualização' : 'consulta') + ' CrediX no contato');
    }
    if (resultado === 'bloqueado') {
      saida.mensagem = 'Cliente CADASTRADO na CrediPay, porém com cadastro BLOQUEADO (frozen) — resolva com o gerente da conta antes de emitir boletos.';
    } else {
      saida.mensagem = msgResultado(resultado, resumo, { request_id: requestId, motivo: motivo, retry_after: retryAfter });
    }
    logger.info('[CREDIX] consulta-limite ' + fmt + ' -> ' + resultado + (requestId ? ' (req ' + requestId + ')' : ''));
    return res.json(saida);
  } catch (e) {
    logger.error('[CREDIX] consulta-limite ' + fmt + ': ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

// ============================================================
// POST /testar-vencimentos (v1.2.79) — DIAGNÓSTICO do esquema de
// installments da CrediPay (maturityDate por parcela). Chamada SEGURA
// por desenho: buyerTaxId = CNPJ do VENDEDOR (AJL), que nunca é
// comprador registrado — a CrediPay NUNCA cria o pedido nem reserva
// limite; a resposta revela se o payload de parcelas passou na validação:
//   BUYER_NOT_FOUND_ERROR -> esquema ACEITO (a recusa é só de comprador);
//   erro citando installment/maturity -> esquema RECUSADO (ler o código).
// Guarda de segurança: se por acaso criar, cancela o pedido na sequência.
// Body: { datas: ['2027-01-15','2027-02-15'], valores_cents?: [...], valor_total_cents?: 100000 }
// ============================================================
router.post('/testar-vencimentos', apiKeyAuth, async function(req, res) {
  var body = req.body || {};
  var datas = Array.isArray(body.datas) ? body.datas.map(function(d) { return String(d || '').trim(); }).filter(Boolean) : [];
  if (!datas.length) {
    return res.json({ success: false, message: 'Informe datas: {"datas": ["2027-01-15", "2027-02-15"]}' });
  }
  var total = parseInt(body.valor_total_cents, 10) || 100000; // R$ 1.000,00 default
  var valores = (Array.isArray(body.valores_cents) && body.valores_cents.length === datas.length)
    ? body.valores_cents.map(function(v) { return parseInt(v, 10) || 0; }) : null;
  var seller = credix.soDigitos((config.credix && config.credix.sellerTaxId) || '22603750000190');
  var installments = [];
  var parcelaBase = Math.floor(total / datas.length);
  for (var i = 0; i < datas.length; i++) {
    var face = valores ? valores[i] : parcelaBase;
    if (!valores && i === datas.length - 1) face = total - parcelaBase * (datas.length - 1);
    installments.push({ maturityDate: datas[i] + 'T03:00:00.000Z', faceValueCents: face });
  }
  var payload = {
    buyerTaxId: seller, // vendedor como comprador — nunca existe -> nada é criado
    sellerTaxId: seller,
    externalId: 'PROBE-VENC-' + Date.now(),
    metadata: { teste: 'probe-maturityDate', integracao: 'AJL middleware (API-Odoo)' },
    installments: installments,
    items: [{ productId: 'TESTE', productName: 'Probe vencimentos', quantity: 1, unitPriceCents: total }],
    contactInformation: { email: 'integracao@ajl.com.br', phone: '41999999999', name: 'Probe', lastName: 'Middleware' },
    shippingLocation: { address1: 'Rua Teste', city: 'Curitiba', region: 'PR', postalCode: '80010000', country: 'Brazil' },
    processingMode: (config.credix && config.credix.processingMode) || 'DDF',
  };
  try {
    var order = await credix.criarPedido(payload);
    var cancelado = null;
    try { await credix.cancelarPedido(order.id); cancelado = true; } catch (eC) { cancelado = eC.message; }
    return res.json({ success: true, observacao: 'ATENÇÃO: pedido teste FOI criado e cancelado na sequência',
      order_id: order.id, cancelado: cancelado, installments_enviadas: installments });
  } catch (e) {
    var code = String(e.credixCode || '');
    var aceito = (code === 'BUYER_NOT_FOUND_ERROR' || code.indexOf('BUYER') !== -1);
    return res.json({ success: true, probe: 'recusado', credix_code: e.credixCode || null,
      message: e.message, credix_context: e.credixContext || null,
      installments_enviadas: installments,
      conclusao: aceito
        ? 'ESQUEMA ACEITO — o array com maturityDate passou na validação de parcelas (a recusa é só o comprador inexistente, esperada e segura)'
        : 'Analise o credix_code: se citar INSTALLMENT/MATURITY/PAYMENT_TERM, o esquema de datas foi recusado pela CrediPay' });
  }
});

// ============================================================
// GET /compradores (v1.2.82) — LEVANTAMENTO de todos os compradores
// CrediPay do vendedor: CNPJ, nome, limite aprovado, limite disponível
// (+ prazo, elegibilidade, frozen). SOMENTE LEITURA — NÃO grava nada
// no Odoo (fonte da planilha de importação; atualização dos contatos
// é feita à parte). Doc oficial: GET /v2/buyers sem taxId lista os
// compradores do vendedor com paginação page/take (1-100) e total.
// Params:
//   ?todos=1          — pagina tudo (take=100, cap de 50 páginas/5000) e
//                       devolve { total, devolvidos, compradores:[resumo] }
//   ?page=&take=      — devolve a página CRUA da CrediPay (p/ conferência)
// ============================================================
router.get('/compradores', apiKeyAuth, async function(req, res) {
  var todos = (req.query.todos === '1' || req.query.todos === 'true');
  var ambiente = (credix.baseUrl().indexOf('pre.') !== -1 ? 'STAGING' : 'PRODUCAO');
  try {
    if (!todos) {
      var bruto = await credix.listarCompradores(req.query.page, req.query.take);
      return res.json({ success: true, ambiente: ambiente, bruto: bruto });
    }
    var pagina = 1, total = null, compradores = [], brutas = 0;
    while (pagina <= 50) { // cap de segurança: 50 x 100 = 5000 compradores
      var r = await credix.listarCompradores(pagina, 100);
      var lista = (r && r.data) || [];
      brutas++;
      if (total === null && r && r.total !== undefined && r.total !== null) total = parseInt(r.total, 10) || null;
      for (var i = 0; i < lista.length; i++) {
        var b = lista[i];
        var o = credix.resumoComprador(b);
        // extras úteis p/ o levantamento (não existem no resumo padrão)
        o.motivo = String(b.reason || '');
        o.inativo = !!b.inactive;
        o.atualizado_limite_em = String(b.creditLimitUpdatedAt || '');
        o.grupo_economico_id = String(b.economicGroupId || '');
        compradores.push(o);
      }
      if (!lista.length) break;
      if (total && compradores.length >= total) break;
      if (lista.length < 100) break;
      pagina++;
    }
    logger.info('[CREDIX] levantamento compradores: ' + compradores.length
      + ' de total ' + total + ' (' + brutas + ' páginas) — ' + ambiente);
    return res.json({ success: true, ambiente: ambiente, total: total,
      devolvidos: compradores.length, compradores: compradores });
  } catch (e) {
    logger.error('[CREDIX] /compradores falhou: ' + e.message);
    return res.json({ success: false, message: msgErroCredix(e), credix_code: e.credixCode || null });
  }
});

module.exports = router;
