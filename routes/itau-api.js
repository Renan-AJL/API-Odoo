/**
 * routes/itau-api.js - Rotas Itau Principais (namespaced: /api/v1/itau/*)
 * Adaptado de itau-odoo/routes/api.js v6.9.4
 * - POST /api/v1/itau/pagar  - Emitir boletos + gerar PDF + push Odoo
 * - POST /api/v1/itau/gerar  - Simplificado para Odoo Server Actions
 * - POST /api/v1/itau/regen  - Regenerar PDF de campos Odoo
 */
const express = require('express');
const router = express.Router();
const { apiKeyAuth } = require('../middleware/auth');
const { emitirBoleto, parseFormaPagamento, consultarBoletoPorNossoNumero, cancelarBoleto, extrairSituacaoBoleto } = require('../services/itau-boleto');
const { storeBoleto, generatePdf, generatePdfFromFields } = require('../services/pdf-boleto');
const { retry } = require('../utils/retry');
const { pushBoletosToOdoo, pushPixToOdoo, pushPixToSaleOrder, pushBoletoHtmlToSaleOrder } = require('../services/odoo-push');
const { criarLinkPagamento } = require('../services/itau-link-pagamento');
const { criarCobrancaPix, consultarCobrancaPix, cancelarCobrancaPix } = require('../services/itau-pix');
const { buildDevedorFromDoc } = require('../utils/pix-devedor');
const { buscarExtratoNormalizado } = require('../services/itau-extrato');
const { criarExtrato, findBankJournal, findExistingStatement } = require('../services/odoo-bank-statement');
const config = require('../config');
const { getOdooClient } = require('../services/odoo-api');
const bwipjs = require('bwip-js');

// === AJL 21/10/2026: numero do documento do boleto SEM o prefixo NF-e/NFe ===
// Pedido do usuario: no boleto deve sair "72642-01/03", nao "NF-e 72642-01/03".
// ex: 'NFe 00072642' -> '72642' | parcelado: '72642' + '-01/03'
function limpaNumeroDoc(nome) {
  var n = String(nome || '').trim().replace(/^NF-?e\s*/i, '').trim();
  n = n.replace(/^0+(?=\d)/, ''); // tira zeros a esquerda
  return n || String(nome || '').trim();
}
function sufixoParcela(num, total) {
  var p = String(parseInt(num || 1, 10)).padStart(2, '0');
  var t = String(parseInt(total || 1, 10)).padStart(2, '0');
  return '-' + p + '/' + t;
}

// === Lock anti-concorrencia PIX ===
// Impede que o Odoo dispare multiplas requisicoes PIX simultaneas pra mesma fatura
var _pixLocks = {};     // faturaId -> Promise (in-flight)
var _pixCache = {};     // faturaId -> { timestamp, response } (resultado recente)
var PIX_LOCK_TTL = 30000;  // 30s - tempo maximo de lock
var PIX_CACHE_TTL = 60000; // 60s - reusa resultado se Odoo reenviar

// === Lock anti-concorrencia BOLETO ===
// Impede triplicacao/quadruplicacao de boletos por clicks multiplos no Odoo
var _boletoLocks = {};     // faturaId -> Promise (in-flight)
var _boletoCache = {};     // faturaId -> { timestamp, response } (resultado recente)
var BOLETO_LOCK_TTL = 45000;  // 45s - tempo maximo de lock (boleto demora mais que PIX)
var BOLETO_CACHE_TTL = 90000; // 90s - reusa resultado se Odoo reenviar

function getPixLockKey(faturaId, faturaName) {
  return String(faturaId || 'name:' + (faturaName || 'unknown'));
}

function getBoletoLockKey(faturaId, faturaName) {
  return String(faturaId || 'name:' + (faturaName || 'unknown'));
}

// === Verificar boleto ativo antes de emitir novo ===
// Consulta Odoo (campos x_studio_itau_*) e Itau API para confirmar status
// Retorna: { podeEmitir: true } ou { podeEmitir: false, motivo: string }
async function checkBoletoAtivo(faturaId, faturaName) {
  var config = require('../config');
  var odooConfig = config.odoo;

  if (!odooConfig || !odooConfig.enabled || !odooConfig.url || faturaId <= 0) {
    // Sem Odoo ou sem faturaId, nao podemos verificar — permite emissao
    return { podeEmitir: true };
  }

  try {
    var xmlrpc = require('xmlrpc');
    var base = odooConfig.url.replace(/\/+$/, '');
    var host = base.replace('https://', '');
    var client = xmlrpc.createSecureClient({ host: host, path: '/xmlrpc/2/common', port: 443 });

    // Auth
    var uid = await new Promise(function(ok, fail) {
      client.methodCall('authenticate', [odooConfig.db, odooConfig.user, odooConfig.password, {}], function(e, r) {
        if (e || !r) return fail(e || new Error('Auth failed'));
        ok(r);
      });
    });

    var objClient = xmlrpc.createSecureClient({ host: host, path: '/xmlrpc/2/object', port: 443 });

    function execKw(model, method, args, kwargs) {
      return new Promise(function(ok, fail) {
        var params = [odooConfig.db, uid, odooConfig.password, model, method, args];
        if (kwargs) params.push(kwargs);
        objClient.methodCall('execute_kw', params, function(e, r) {
          if (e) return fail(e);
          ok(r);
        });
      });
    }

    // Ler campos da fatura
    var fieldsToRead = ['x_studio_itau_situacao', 'x_studio_itau_nosso_numero',
      'x_studio_itau_boleto_status', 'x_studio_boleto_cancelado'];
    var invoiceData = await execKw('account.move', 'read', [[faturaId]], { fields: fieldsToRead });

    if (!invoiceData || !invoiceData.length) {
      return { podeEmitir: true }; // Fatura nao encontrada, permite
    }

    var inv = invoiceData[0];
    var situacao = (inv.x_studio_itau_situacao || '').toLowerCase();
    var boletoStatus = (inv.x_studio_itau_boleto_status || '').toLowerCase();
    var nossoNumero = inv.x_studio_itau_nosso_numero || '';
    var boletoCancelado = inv.x_studio_boleto_cancelado || false;

    console.log('[BOLETO-CHECK] Fatura ' + faturaId + ': situacao=' + situacao +
      ' | boleto_status=' + boletoStatus + ' | nn=' + nossoNumero +
      ' | cancelado=' + boletoCancelado);

    // Se boleto foi cancelado ou expirado, pode emitir novo
    if (boletoCancelado || situacao === 'cancelado' || situacao === 'expirado' ||
        boletoStatus === 'cancelado' || boletoStatus === 'expirado') {
      console.log('[BOLETO-CHECK] Boleto anterior cancelado/expirado. Pode emitir novo.');
      return { podeEmitir: true };
    }

    // Se nao tem nosso_numero, nao tem boleto emitido
    if (!nossoNumero) {
      console.log('[BOLETO-CHECK] Sem nosso_numero. Pode emitir.');
      return { podeEmitir: true };
    }

    // Se situacao = emitido ou em_aberto, verificar no Itau se ainda ativo
    if (situacao === 'emitido' || boletoStatus === 'em_aberto' || situacao === '' && nossoNumero) {
      // Tentar consultar boleto no Itau
      try {
        var nnFirst = nossoNumero.split(' | ')[0].trim(); // Pega primeiro se multiplos
        var consultaResult = await consultarBoletoPorNossoNumero(nnFirst);

        if (consultaResult && consultaResult.dados) {
          var dados = consultaResult.dados;
          // AJL 28/11/2026: extrator entende resposta da API nova (boletoscash
          // v2, que pode virar lista/objeto em niveis diferentes) e a legada
          var situacaoItau = extrairSituacaoBoleto(dados);
          console.log('[BOLETO-CHECK] Itau situacao_boleto (' + (consultaResult.metodo || '?') + '): ' + situacaoItau);

          // Se boleto esta ativo (em_aberto, registrado, etc), BLOQUEAR.
          // Situacao desconhecida ('') tb bloqueia — por seguranca.
          if (situacaoItau === 'em_aberto' || situacaoItau === 'registrado' ||
              situacaoItau === 'aberto' || situacaoItau === 'efetivado' ||
              situacaoItau === 'normal' || situacaoItau === '') {
            return {
              podeEmitir: false,
              motivo: 'Primeiro, cancele o boleto no Itaú para nova emissão. Nosso Número: ' + nnFirst,
              nossoNumero: nnFirst,
            };
          }

          // Se baixado/cancelado no Itau, pode emitir novo
          if (situacaoItau.indexOf('cancelado') >= 0 || situacaoItau.indexOf('baixado') >= 0 ||
              situacaoItau.indexOf('pago') >= 0) {
            console.log('[BOLETO-CHECK] Boleto ' + situacaoItau + ' no Itau. Pode emitir novo.');
            return { podeEmitir: true };
          }
        }
      } catch (itauErr) {
        console.warn('[BOLETO-CHECK] Erro ao consultar Itau: ' + itauErr.message);
        // Se nao conseguiu consultar o Itau, e temos situacao=emitido no Odoo,
        // BLOQUEIA por seguranca (nao sabemos se o boleto ainda esta ativo)
        return {
          podeEmitir: false,
          motivo: 'Primeiro, cancele o boleto no Itaú para nova emissão. Nosso Número: ' + nossoNumero.split(' | ')[0] + ' (não foi possível verificar status no Itaú)',
          nossoNumero: nossoNumero.split(' | ')[0],
        };
      }
    }

    // Se situacao = pago, pode emitir novo (boleto ja foi pago)
    if (situacao === 'pago' || boletoStatus === 'pago') {
      console.log('[BOLETO-CHECK] Boleto anterior ja pago. Pode emitir novo.');
      return { podeEmitir: true };
    }

    // Default: se tem nosso_numero e situacao nao e cancelado/expirado/pago, bloqueia
    if (nossoNumero && situacao !== 'cancelado' && situacao !== 'expirado' && situacao !== 'pago' &&
        boletoStatus !== 'cancelado' && boletoStatus !== 'expirado' && boletoStatus !== 'pago') {
      return {
        podeEmitir: false,
        motivo: 'Primeiro, cancele o boleto no Itaú para nova emissão. Nosso Número: ' + nossoNumero.split(' | ')[0],
        nossoNumero: nossoNumero.split(' | ')[0],
      };
    }

    return { podeEmitir: true };
  } catch (err) {
    console.warn('[BOLETO-CHECK] Erro na verificacao: ' + err.message);
    // Falha FECHADA: se nao conseguimos verificar, BLOQUEIA emissao por seguranca.
    // Evita duplicacao quando Odoo ou API Itau estao instaveis.
    return {
      podeEmitir: false,
      motivo: 'Primeiro, cancele o boleto no Itaú para nova emissão. Não foi possível verificar o status do boleto (' + (err.message || 'erro desconhecido') + ')',
    };
  }
}

/**
 * Posta nota no chatter da invoice quando emissao de boleto e bloqueada
 * Para rastreabilidade: o usuario ve no historico da fatura por que foi bloqueado
 */
async function postBoletoBlockedChatter(faturaId, motivo) {
  var config = require('../config');
  var odooConfig = config.odoo;
  if (!odooConfig || !odooConfig.enabled || !odooConfig.url || !faturaId || faturaId <= 0) return;

  try {
    var xmlrpc = require('xmlrpc');
    var base = odooConfig.url.replace(/\/+$/, '');
    var host = base.replace('https://', '');
    var client = xmlrpc.createSecureClient({ host: host, path: '/xmlrpc/2/common', port: 443 });

    var uid = await new Promise(function(ok, fail) {
      client.methodCall('authenticate', [odooConfig.db, odooConfig.user, odooConfig.password, {}], function(e, r) {
        if (e || !r) return fail(e || new Error('Auth failed'));
        ok(r);
      });
    });

    var objClient = xmlrpc.createSecureClient({ host: host, path: '/xmlrpc/2/object', port: 443 });
    var htmlBody = '<b>⚠️ Emissão de Boleto BLOQUEADA</b><br/>' + (motivo || 'Boleto ativo encontrado');
    await new Promise(function(ok, fail) {
      objClient.methodCall('execute_kw', [odooConfig.db, uid, odooConfig.password, 'mail.message', 'create', [{
        model: 'account.move',
        res_id: faturaId,
        body: htmlBody,
        message_type: 'comment',
        subtype_xmlid: 'mail.mt_note',
      }]], function(e, r) {
        if (e) return fail(e);
        ok(r);
      });
    });
    console.log('[BOLETO-BLOCKED-CHATTER] Nota postada na fatura ' + faturaId);
  } catch (err) {
    console.warn('[BOLETO-BLOCKED-CHATTER] Erro ao postar chatter:', err.message);
  }
}

// === VALOR DA COBRANCA = VALOR DA NF (vNF) / TOTAL DA VENDA ===
// Regra AJL (21/10/2026): valor de NF = valor do boleto, parcelado ou a vista.
// O valor autorizado na NF-e (vNF no XML) e exatamente o amount_total da
// fatura no Odoo (vProd com ICMS por dentro + IPI por fora + outros).
// A regra antiga (amount_untaxed + IPI) errava quando a fatura tem ICMS
// "por fora" (ex: NF 72864: boleto saiu 616,07 e a NF 690,00).
// Aqui garantimos o valor fiscal correto lendo a fatura no Odoo: amount_total.
//
// Regra AJL (29/10/2026 — caso S03464): PIX/boleto gerados NO MOMENTO DA VENDA
// (pedido/cotacao 'S...') usam o TOTAL DA VENDA — o amount_total do sale.order,
// o mesmo valor que vai para a NF depois do faturamento.
// Antes: pedido 'S...' passava direto com o valor enviado pela Server Action do
// Odoo, que recalculou errado por quantidade (S03464: PIX saiu R$ 112.640,00
// para uma venda de R$ 800,00). Agora o valor e lido autoritativamente do
// pedido no Odoo; o valor informado e usado apenas como fallback.
var _valorIpiCache = {};
var SO_NAME_RE = /^S\d{3,}$/i; // pedido/cotacao de venda: S03464, S1234...
async function corrigirValorFatura(faturaName, faturaId, valorInformado) {
  var informado = Math.round((parseFloat(valorInformado) || 0) * 100) / 100;
  try {
    var oc = config.odoo;
    if (!oc || !oc.enabled || !oc.url) return informado;
    var nm = String(faturaName || '').trim();
    var isNFe = /^NFe/i.test(nm);
    var isSO = !isNFe && SO_NAME_RE.test(nm);
    if (!isNFe && !isSO) return informado; // outros nomes: comportamento historico
    // FIX 23/10 (incidente 4 boletos): lookup por ID quando disponivel — o NOME
    // 'NFe NNNNNNNN' e renomeado pelo middleware durante a emissao e duas faturas
    // do mesmo ciclo podem dividir o mesmo nome -> leitura da fatura ERRADA.
    // Pedido de venda: lookup SEMPRE por NOME (o id enviado pela SA e id de
    // sale.order — usar account.move por id colidiria com outra fatura).
    var cacheKey = isSO ? ('so:' + nm) : ((faturaId > 0) ? ('id:' + faturaId) : ('nm:' + nm));
    var cached = _valorIpiCache[cacheKey];
    if (cached && (Date.now() - cached.ts) < 60000) return cached.valor;

    var xmlrpcV = require('xmlrpc');
    var baseV = oc.url.replace(/\/+$/, '');
    var hostV = baseV.replace('https://', '').replace('http://', '');
    var commonV = xmlrpcV.createSecureClient({ host: hostV, path: '/xmlrpc/2/common', port: 443 });
    var modelsV = xmlrpcV.createSecureClient({ host: hostV, path: '/xmlrpc/2/object', port: 443 });
    var uidV = await new Promise(function(ok, fail) {
      commonV.methodCall('authenticate', [oc.db, oc.user, oc.password, {}], function(e, r) {
        if (e || !r) return fail(e || new Error('auth failed')); ok(r);
      });
    });
    function ekwV(model, method, args, kwargs) {
      return new Promise(function(ok, fail) {
        var params = [oc.db, uidV, oc.password, model, method, args];
        if (kwargs) params.push(kwargs);
        modelsV.methodCall('execute_kw', params, function(e, r) {
          if (e) return fail(e); ok(r);
        });
      });
    }

    var total = 0;
    if (isSO) {
      // TOTAL DA VENDA: amount_total do pedido/cotacao (mesmo valor da NF futura)
      var soKw = { limit: 1, order: 'id desc' };
      var soIds = await ekwV('sale.order', 'search', [[['name', '=', nm]]], soKw);
      if (soIds && soIds.length) {
        var so = await ekwV('sale.order', 'read', [soIds, ['amount_total']]);
        total = parseFloat((so && so[0] && so[0].amount_total) || 0) || 0;
      }
    } else {
      var domain = (faturaId > 0)
        ? [['id', '=', faturaId], ['move_type', '=', 'out_invoice']]
        : [['name', '=', nm], ['move_type', '=', 'out_invoice']];
      var ids = await ekwV('account.move', 'search', [domain], { limit: 1 });
      if (ids && ids.length) {
        var inv = await ekwV('account.move', 'read', [ids, ['amount_total']]);
        total = parseFloat((inv && inv[0] && inv[0].amount_total) || 0) || 0;
      }
    }
    var valor = Math.round(total * 100) / 100;
    if (valor <= 0) return informado;
    if (Math.abs(valor - informado) > 0.01) {
      console.warn('[VALOR-VENDA] ' + nm + ': valor informado R$ ' + informado.toFixed(2) +
        ' -> corrigido p/ R$ ' + valor.toFixed(2) +
        (isSO ? ' (amount_total do pedido = total da venda)' : ' (amount_total da fatura = vNF)'));
    }
    _valorIpiCache[cacheKey] = { ts: Date.now(), valor: valor };
    return valor;
  } catch (eV) {
    console.warn('[VALOR-VENDA] Correcao falhou (usando valor informado):', eV.message);
    return informado;
  }
}
// Alias retrocompatibilidade
var corrigirValorComIpi = corrigirValorFatura;

// === ENTRADA + PARCELAMENTO (demanda AJL 21/10/2026) ===
// Le os campos x_studio da fatura (copiados do pedido pela automacao 115):
//   x_studio_valor_entrada (Monetary) — entrada paga a vista (NAO vira boleto)
//   x_studio_qtd_parcelas  (Integer)  — numero de parcelas mensais no Itau
//   x_studio_parcela_ids   (O2M x_fatura.parcela) — CONFIGURACAO editavel pelo financeiro:
//       data (x_data) e valor (x_valor) de cada parcela. Quando existe, TEM PRIORIDADE
//       sobre o calculo automatico 30/60/90 (demanda 22/10/2026 — so vale para E+P).
// Retorna { entrada, qtdParcelas, financiado, parcelasConfig? } onde financiado = vNF - entrada.
function dataIsoEP(v) {
  if (!v) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    return v.toISOString().slice(0, 10);
  }
  var mEP = String(v).match(/\d{4}-\d{2}-\d{2}/);
  return mEP ? mEP[0] : '';
}
var _epCache = {};
async function lerFaturaEntradaParcelamento(faturaName, faturaId, valorNF) {
  var out = { entrada: 0, qtdParcelas: 0, financiado: Math.round((parseFloat(valorNF) || 0) * 100) / 100 };
  try {
    var oc = config.odoo;
    if (!oc || !oc.enabled || !oc.url) return out;
    // FIX 23/10 (incidente 4 boletos): cache/lookup por ID quando disponivel —
    // o nome 'NFe NNNNNNNN' muda durante a emissao (rename do middleware) e pode
    // colidir entre faturas do mesmo ciclo; ID e inequivoco. Pedidos/'S...' seguem
    // o comportamento historico (lookup por nome — nao acham fatura).
    var nmEP = String(faturaName || '').trim();
    var usaIdEP = ((/^NFe/i.test(nmEP) || !nmEP) && faturaId > 0);
    var cacheKey = usaIdEP ? ('id:' + faturaId) : ('nm:' + nmEP);
    if (_epCache[cacheKey] && (Date.now() - _epCache[cacheKey].ts) < 60000) return _epCache[cacheKey].dados;

    var xmlrpcEP = require('xmlrpc');
    var baseEP = oc.url.replace(/\/+$/, '');
    var hostEP = baseEP.replace('https://', '').replace('http://', '');
    var commonEP = xmlrpcEP.createSecureClient({ host: hostEP, path: '/xmlrpc/2/common', port: 443 });
    var modelsEP = xmlrpcEP.createSecureClient({ host: hostEP, path: '/xmlrpc/2/object', port: 443 });
    var uidEP = await new Promise(function(ok, fail) {
      commonEP.methodCall('authenticate', [oc.db, oc.user, oc.password, {}], function(e, r) {
        if (e || !r) return fail(e || new Error('auth failed')); ok(r);
      });
    });
    function ekwEP(model, method, args, kwargs) {
      return new Promise(function(ok, fail) {
        var params = [oc.db, uidEP, oc.password, model, method, args];
        if (kwargs) params.push(kwargs);
        modelsEP.methodCall('execute_kw', params, function(e, r) {
          if (e) return fail(e); ok(r);
        });
      });
    }

    var domainEP = usaIdEP
      ? [['id', '=', faturaId], ['move_type', '=', 'out_invoice']]
      : [['name', '=', nmEP], ['move_type', '=', 'out_invoice']];
    var idsEP = await ekwEP('account.move', 'search', [domainEP], { limit: 1 });
    if (idsEP && idsEP.length) {
      var invEP = await ekwEP('account.move', 'read', [idsEP, ['amount_total', 'x_studio_valor_entrada', 'x_studio_qtd_parcelas', 'x_studio_parcela_ids']]);
      var rec = (invEP && invEP[0]) || {};
      out.entrada = Math.round((parseFloat(rec.x_studio_valor_entrada) || 0) * 100) / 100;
      out.qtdParcelas = parseInt(rec.x_studio_qtd_parcelas) || 0;
      var totalNF = Math.round((parseFloat(rec.amount_total) || valorNF) * 100) / 100;
      // Seguranca: entrada invalida (>= vNF ou negativa) -> financia o total
      if (out.entrada <= 0 || out.entrada >= totalNF) {
        console.warn('[E+P] Entrada invalida (R$ ' + out.entrada.toFixed(2) + ') para vNF R$ ' + totalNF.toFixed(2) + ' — financiando o valor total');
        out.entrada = 0;
      }
      out.financiado = Math.round((totalNF - out.entrada) * 100) / 100;
      // === CONFIGURACAO das parcelas editada pelo financeiro (x_fatura.parcela) ===
      var parcIdsEP = rec.x_studio_parcela_ids || [];
      if (parcIdsEP && parcIdsEP.length) {
        try {
          var parcRecs = await ekwEP('x_fatura.parcela', 'read', [parcIdsEP, ['x_numero', 'x_data', 'x_valor']]);
          var cfgEP = [];
          (parcRecs || []).forEach(function(pEP) {
            var dISO = dataIsoEP(pEP.x_data);
            var vP = Math.round((parseFloat(pEP.x_valor) || 0) * 100) / 100;
            if (dISO && vP > 0) cfgEP.push({ numero: parseInt(pEP.x_numero) || 0, data: dISO, valor: vP });
          });
          cfgEP.sort(function(aEP, bEP) { return (aEP.numero || 999) - (bEP.numero || 999); });
          cfgEP.forEach(function(pEP, ixEP) { if (!pEP.numero) pEP.numero = ixEP + 1; });
          if (cfgEP.length) out.parcelasConfig = cfgEP;
        } catch (eCfg) {
          console.warn('[E+P] Falha ao ler configuracao das parcelas (usando 30/60/90): ' + eCfg.message);
        }
      }
      console.log('[E+P] ' + cacheKey + ': vNF=R$ ' + totalNF.toFixed(2) + ' entrada=R$ ' + out.entrada.toFixed(2) + ' financiado=R$ ' + out.financiado.toFixed(2) + ' x ' + (out.qtdParcelas || 1) + ' parcelas' + (out.parcelasConfig ? ' [CONFIG: ' + out.parcelasConfig.length + ' parcela(s) editada(s)]' : ' [30/60/90]'));
    }
    _epCache[cacheKey] = { ts: Date.now(), dados: out };
    return out;
  } catch (eEP) {
    console.warn('[E+P] Falha ao ler campos E+P da fatura (financiando valor total): ' + eEP.message);
    return out;
  }
}

// --- Deteccao de cartao por bandeira ---
var BANDEIRAS = ['VISA', 'MASTER', 'ELO', 'AMEX', 'HIPERCARD', 'HIPER'];

function detectarCartao(formaPag) {
  if (!formaPag) return null;
  var n = formaPag.trim().toUpperCase();
  for (var i = 0; i < BANDEIRAS.length; i++) {
    var b = BANDEIRAS[i];
    if (n.indexOf(b) === 0 || n.indexOf(b + ' ') === 0) {
      var debito = n.indexOf('DEBITO') >= 0 || n.indexOf('DEB') >= 0;
      var parcelas = 1;
      var match = n.match(/(\d+)\s*(VEZES|X|VEZ)/);
      if (match) parcelas = parseInt(match[1]);
      return { bandeira: b, parcelas: parcelas, debito: debito };
    }
  }
  // Generico: CARTAO, CARTAO CREDITO, CREDITO, etc.
  if (n.indexOf('CART') === 0 || n.indexOf('CREDITO') === 0) {
    var debito = n.indexOf('DEBITO') >= 0 || n.indexOf('DEB') >= 0;
    var parcelas = 1;
    var match = n.match(/(\d+)\s*(VEZES|X|VEZ)/);
    if (match) parcelas = parseInt(match[1]);
    return { bandeira: 'CARTAO', parcelas: parcelas, debito: debito };
  }
  return null;
}

// --- Handler de pagamento em cartao ---
async function handleCartao(req, res, d, cartaoInfo) {
  var fat = d.fatura || {};
  var faturaName = fat.name || fat.seu_numero || d.fatura_name || '';
  var faturaId = (fat.id || d.fatura_id) ? parseInt(String(fat.id || d.fatura_id)) : 0;
  // AJL: valor = vNF (amount_total da fatura) — igual NF, a vista ou parcelado
  var valorTotal = await corrigirValorComIpi(faturaName, faturaId, parseFloat(fat.valor_nominal || d.fatura_valor) || 0);
  var pag = d.pagador || {};

  console.log('[API/CARTAO] Fatura:', faturaName, '| Valor:', valorTotal, '| Bandeira:', cartaoInfo.bandeira);

  if (valorTotal <= 0) {
    return res.json({ success: false, message: 'Valor invalido para pagamento em cartao' });
  }

  if (!config.rede.pv || !config.rede.chaveIntegracao) {
    console.error('[API/CARTAO] Rede nao configurada. PV:', config.rede.pv ? 'OK' : 'faltando',
      '| Chave:', config.rede.chaveIntegracao ? 'OK' : 'faltando');
    return res.json({
      success: false,
      message: 'Rede nao configurada. Defina REDE_PV e REDE_CHAVE_INTEGRACAO nas variaveis de ambiente.',
    });
  }

  try {
    var linkResult = await criarLinkPagamento({
      valor: valorTotal,
      seu_numero: faturaName || String(Date.now()),
      descricao: 'Fatura ' + faturaName,
      parcelas: cartaoInfo.parcelas,
      nome_pagador: pag.nome || d.pagador_nome || '',
      cpf_cnpj_pagador: pag.cpf_cnpj || d.pagador_cpf || '',
      email_pagador: pag.email || '',
      expiracao: 7 * 86400,
      host: req.protocol + '://' + req.get('host'),
    });

    var checkoutUrl = linkResult.link || '';

    if (!checkoutUrl) {
      console.error('[API/CARTAO] Checkout criado mas sem URL. Resposta bruta:', JSON.stringify(linkResult.raw));
      return res.json({
        success: false,
        message: 'Checkout criado porem sem URL de pagamento. Verificar resposta da Rede.',
        detail: linkResult.raw,
      });
    }

    console.log('[API/CARTAO] Checkout URL gerada:', checkoutUrl.substring(0, 80) + '...');

    res.json({
      success: true,
      data: {
        forma_pagamento: d.forma_pagamento,
        total_parcelas: 1,
        valor_total: valorTotal.toFixed(2),
        fatura_name: faturaName || '(nao informado)',
        fatura_id: faturaId || 0,
        pagamentos: [{
          tipo: cartaoInfo.debito ? 'cartao_debito' : 'cartao_credito',
          parcela: 1,
          total_parcelas: 1,
          valor_titulo: valorTotal.toFixed(2),
          bandeira: cartaoInfo.bandeira,
          parcelas: cartaoInfo.parcelas,
          pix_copia_cola: checkoutUrl,
          link_checkout: checkoutUrl,
          checkout_id: linkResult.id || '',
        }],
        odoo_push: 'nao_aplicavel',
      }
    });

  } catch (err) {
    console.error('[API/CARTAO] ERRO:', err.message);
    if (err.detail) console.error('[API/CARTAO] Detalhes:', JSON.stringify(err.detail));
    res.json({
      success: false,
      message: 'Erro ao gerar link de pagamento: ' + (err.message || 'Erro desconhecido'),
    });
  }
}

function calcDataVenc(base, dias) {
  var db = base ? new Date(base + 'T12:00:00') : new Date();
  var hj = new Date(); hj.setHours(0,0,0,0);
  if (db <= hj) db = new Date();
  db.setDate(db.getDate() + dias);
  var a = db.getFullYear();
  var m = String(db.getMonth()+1).padStart(2,'0');
  var d = String(db.getDate()).padStart(2,'0');
  return a+'-'+m+'-'+d;
}

/**
 * Demanda 22/10/2026: parcelas EDITAVEIS para TODAS as formas que emitem boleto
 * (Entrada+Parcelamento, DIN+BOLETO, BOLETO 30/60/90, 1 + 30 BOLETO, ENTRADA+CHQ...).
 * Fonte da verdade (fatura): x_studio_valor_entrada / x_studio_qtd_parcelas /
 * x_fatura.parcela (valores e datas por boleto) — lidos por lerFaturaEntradaParcelamento.
 * Prioridade: 1) parcelasConfig (valor/data por boleto)  2) qtd/entrada (split igual,
 * preservando os dias do parse quando a contagem bate).
 * Retorna { plano, aviso } ou null quando nada configurado (mantem o plano do parse).
 */
function aplicarConfigBoleto(planoParse, ep) {
  if (!ep) return null;
  var temConfig = ep.parcelasConfig && ep.parcelasConfig.length > 0;
  var temQtd = (parseInt(ep.qtdParcelas) || 0) > 0;
  var temEntrada = (parseFloat(ep.entrada) || 0) > 0;
  if (!temConfig && !temQtd && !temEntrada) return null;

  var nParc = temConfig ? ep.parcelasConfig.length
    : Math.max(1, Math.min(parseInt(ep.qtdParcelas) || (planoParse && planoParse.parcelas ? planoParse.parcelas.length : 1), 60));
  var parcelas = [];
  if (temConfig) {
    parcelas = ep.parcelasConfig.map(function (pc, ix) {
      return { numero: pc.numero || (ix + 1), dias: 0, valor_pct: 0, valorFixo: pc.valor, dataFixa: pc.data };
    });
    var somaCfg = 0;
    for (var s = 0; s < parcelas.length; s++) somaCfg += parcelas[s].valorFixo;
    somaCfg = Math.round(somaCfg * 100) / 100;
    var dif = Math.round((somaCfg - (ep.financiado || 0)) * 100) / 100;
    var aviso = (Math.abs(dif) > 0.05)
      ? ('Soma das parcelas configuradas (R$ ' + somaCfg.toFixed(2) + ') difere do financiado (R$ ' +
        (ep.financiado || 0).toFixed(2) + ') — boletos emitidos com os valores configurados')
      : '';
    return { plano: { tipo: 'boleto', parcelas: parcelas, baseValor: ep.financiado, epBaseHoje: true }, aviso: aviso };
  }
  // Preserva os DIAS do parse quando a contagem bate (ex: BOLETO 30/60 com entrada)
  var diasParse = (planoParse && planoParse.tipo === 'boleto' && planoParse.parcelas &&
    planoParse.parcelas.length === nParc) ? planoParse.parcelas.map(function (p) { return p.dias; }) : null;
  for (var i = 1; i <= nParc; i++) {
    parcelas.push({ numero: i, dias: diasParse ? diasParse[i - 1] : i * 30, valor_pct: 100 / nParc });
  }
  return { plano: { tipo: 'boleto', parcelas: parcelas, baseValor: ep.financiado, epBaseHoje: true }, aviso: '' };
}

// ================== PREVIEW DO PLANO DE BOLETOS (sem emitir) ==================
// GET /api/v1/itau/plano-preview?fatura_name=NFe%2000072944  |  ?fatura_id=123
// Demanda 22/10 (parcelas editaveis): mostra EXATAMENTE o plano que o /pagar
// usaria — parse da forma + entrada/qtd/tabela x_fatura.parcela da fatura.
// Nao emite boleto, nao grava nada — ferramenta de conferencia do financeiro.
router.get('/plano-preview', apiKeyAuth, async function(req, res) {
  try {
    var faturaNamePrev = String(req.query.fatura_name || req.query.fatura || '').trim();
    var faturaIdPrev = req.query.fatura_id ? parseInt(req.query.fatura_id) : 0;
    if (!faturaNamePrev && !faturaIdPrev) {
      return res.json({ success: false, message: 'Informe fatura_name ou fatura_id' });
    }
    var ocPrev = config.odoo;
    if (!ocPrev || !ocPrev.enabled || !ocPrev.url) {
      return res.json({ success: false, message: 'Odoo nao configurado' });
    }
    var cliPrev = getOdooClient();
    if (!cliPrev.uid) await cliPrev.authenticate();
    var domPrev = faturaNamePrev
      ? [['name', '=', faturaNamePrev], ['move_type', '=', 'out_invoice']]
      : [['id', '=', faturaIdPrev], ['move_type', '=', 'out_invoice']];
    var idsPrev = await cliPrev.execute('account.move', 'search', [domPrev], { limit: 1 });
    if (!idsPrev || !idsPrev.length) {
      return res.json({ success: false, message: 'Fatura nao encontrada: ' + (faturaNamePrev || faturaIdPrev) });
    }
    var recsPrev = await cliPrev.execute('account.move', 'read', [idsPrev,
      ['name', 'state', 'amount_total', 'x_studio_forma_de_pagamento',
       'x_studio_valor_entrada', 'x_studio_qtd_parcelas']]);
    var invPrev = (recsPrev && recsPrev[0]) || {};
    var formaPrev = invPrev.x_studio_forma_de_pagamento || '';
    var valorPrev = await corrigirValorComIpi(invPrev.name, invPrev.id, invPrev.amount_total || 0);
    var upPrev = formaPrev.trim().toUpperCase();
    var usaCfgPrev = upPrev.indexOf('BOL') >= 0 || upPrev.indexOf('ENTRADA') >= 0;
    var epPrev = { entrada: 0, qtdParcelas: 0, financiado: valorPrev };
    if (usaCfgPrev) {
      epPrev = await lerFaturaEntradaParcelamento(invPrev.name, invPrev.id, valorPrev);
    }
    var planoPrev = parseFormaPagamento(formaPrev);
    var avisoPrev = '';
    if (usaCfgPrev) {
      var cfgPrev = aplicarConfigBoleto(planoPrev, epPrev);
      if (cfgPrev) {
        planoPrev = cfgPrev.plano;
        avisoPrev = cfgPrev.aviso || '';
      }
    }
    if (!planoPrev || planoPrev.tipo !== 'boleto' || !planoPrev.parcelas || !planoPrev.parcelas.length) {
      return res.json({
        success: true,
        fatura: { id: invPrev.id, name: invPrev.name, state: invPrev.state },
        forma_pagamento: formaPrev,
        gera_boleto: false,
        message: 'Forma nao gera boleto pelo parser atual',
      });
    }
    var basePrev = (typeof planoPrev.baseValor === 'number' && planoPrev.baseValor > 0) ? planoPrev.baseValor : valorPrev;
    var totPrev = planoPrev.parcelas.length;
    var parcListPrev = [];
    var somaPrev = 0;
    for (var ip = 0; ip < totPrev; ip++) {
      var pp = planoPrev.parcelas[ip];
      var vp;
      if (typeof pp.valorFixo === 'number' && pp.valorFixo > 0) {
        vp = Math.round(pp.valorFixo * 100) / 100;
      } else {
        vp = Math.round((basePrev * pp.valor_pct / 100) * 100) / 100;
        if (ip === totPrev - 1) {
          var somaj = 0;
          for (var jp = 0; jp < totPrev - 1; jp++) somaj += Math.round((basePrev * planoPrev.parcelas[jp].valor_pct / 100) * 100) / 100;
          vp = Math.round((basePrev - somaj) * 100) / 100;
        }
      }
      somaPrev += vp;
      var dvPrev = (pp.dataFixa && /^\d{4}-\d{2}-\d{2}$/.test(pp.dataFixa))
        ? pp.dataFixa
        : calcDataVenc('', pp.dias);
      parcListPrev.push({
        numero: pp.numero || (ip + 1),
        dias: pp.dias || 0,
        data_vencimento: dvPrev,
        valor: vp,
        origem: (typeof pp.valorFixo === 'number' && pp.valorFixo > 0) ? 'config_fatura' : 'calculo',
      });
    }
    res.json({
      success: true,
      fatura: { id: invPrev.id, name: invPrev.name, state: invPrev.state, amount_total: valorPrev },
      forma_pagamento: formaPrev,
      gera_boleto: true,
      valor_entrada: epPrev.entrada || 0,
      valor_financiado: basePrev,
      usa_config_fatura: !!(epPrev.parcelasConfig && epPrev.parcelasConfig.length),
      qtd_parcelas_campo: epPrev.qtdParcelas || 0,
      total_parcelas: totPrev,
      soma_parcelas: Math.round(somaPrev * 100) / 100,
      aviso_config: avisoPrev,
      parcelas: parcListPrev,
    });
  } catch (ePrev) {
    console.error('[API/PREVIEW] ERRO:', ePrev.message);
    res.json({ success: false, message: 'Erro no preview: ' + (ePrev.message || ePrev) });
  }
});

router.post('/pagar', apiKeyAuth, async function(req, res) {
  try {
    var d = req.body;

    console.log('[API] === NOVA REQUISICAO DE PAGAMENTO ===');
    console.log('[API] Body keys:', Object.keys(d).join(', '));
    var formaPag = d.forma_pagamento || '';
    console.log('[API] forma_pagamento:', formaPag);

    // === DETECTAR PAGAMENTO EM CARTAO ===
    var cartaoInfo = detectarCartao(formaPag);
    if (cartaoInfo) {
      console.log('[API] Pagamento em cartao detectado:', cartaoInfo.bandeira, cartaoInfo.parcelas, 'x');
      return await handleCartao(req, res, d, cartaoInfo);
    }

    // === DETECTAR PAGAMENTO PIX ===
    if (formaPag.trim().toUpperCase().indexOf('PIX') === 0) {
      return await handlePix(req, res, d);
    }

    var fat = d.fatura || {};
    var fatNameFromNested = fat.name || fat.seu_numero || '';
    var fatNameFromFlat = d.fatura_name || d.invoice_name || '';
    var faturaName = fatNameFromNested || fatNameFromFlat;
    var faturaId = (fat.id || d.fatura_id || d.invoice_id) ? parseInt(String(fat.id || d.fatura_id || d.invoice_id)) : 0;
    // AJL: valor do boleto = vNF (amount_total) — igual NF, a vista ou parcelado
    var valorTotal = await corrigirValorComIpi(faturaName, faturaId, parseFloat(fat.valor_nominal || d.fatura_valor) || 0);
    var dataVencBase = fat.data_vencimento || d.fatura_vencimento || '';

    // === ENTRADA + PARCELAMENTO (demanda 8) + PARCELAS EDITAVEIS para TODAS as
    // formas com boleto (demanda 22/10): entrada, qtd e data/valor por parcela
    // vem da fatura (x_studio_valor_entrada / x_studio_qtd_parcelas / x_fatura.parcela)
    var upPag = formaPag.trim().toUpperCase();
    var isEntradaParceladaPagar = upPag.indexOf('ENTRADA') >= 0 && upPag.indexOf('PARCEL') >= 0;
    var usaConfigBoletoPagar = upPag.indexOf('BOL') >= 0 || upPag.indexOf('ENTRADA') >= 0;
    var epDadosPagar = { entrada: 0, qtdParcelas: 0, financiado: valorTotal };
    if (usaConfigBoletoPagar) {
      epDadosPagar = await lerFaturaEntradaParcelamento(faturaName, faturaId, valorTotal);
    }

    var pag = d.pagador || {};

    var plano = parseFormaPagamento(formaPag);
    var avisoConfigPagar = '';
    if (isEntradaParceladaPagar || usaConfigBoletoPagar) {
      // E+P / formas com boleto: N boletos do VALOR FINANCIADO (vNF - entrada).
      // A entrada nao vira boleto — e paga a vista na emissao.
      // Se o financeiro configurou data/valor por parcela na fatura
      // (x_fatura.parcela), usa a CONFIGURACAO; senao mantem o plano do parse.
      var planoCfgPagar = aplicarConfigBoleto(plano, epDadosPagar);
      if (planoCfgPagar) {
        plano = planoCfgPagar.plano;
        avisoConfigPagar = planoCfgPagar.aviso || '';
        if (avisoConfigPagar) console.warn('[API/BOLETO] AVISO CONFIG: ' + avisoConfigPagar);
        console.log('[API/BOLETO] ' + plano.parcelas.length + ' boleto(s) do FINANCIADO R$ ' + epDadosPagar.financiado.toFixed(2) +
          ' (entrada R$ ' + epDadosPagar.entrada.toFixed(2) +
          (epDadosPagar.parcelasConfig ? ', CONFIG do financeiro' : ', 30/60/90 auto') + ')');
      }
    }
    console.log('[API] Plano parsed:', JSON.stringify(plano));

    // === GUARDA DE SANIDADE (incidente 23/10 — 4 boletos errados) ===
    // entrada + financiado PRECISAM bater com o total da fatura. Se nao bater,
    // os dados E+P nao pertencem a esta fatura (leitura desalinhada) — ABORTA
    // SEM EMITIR, antes de criar qualquer boleto no Itau.
    var epTemDadosPagar = epDadosPagar && ((parseFloat(epDadosPagar.entrada) || 0) > 0 ||
      (parseInt(epDadosPagar.qtdParcelas) || 0) > 0 ||
      (epDadosPagar.parcelasConfig && epDadosPagar.parcelasConfig.length));
    if (epTemDadosPagar && valorTotal > 0) {
      var somaEPCheck = Math.round(((parseFloat(epDadosPagar.financiado) || 0) + (parseFloat(epDadosPagar.entrada) || 0)) * 100) / 100;
      if (Math.abs(somaEPCheck - valorTotal) > 0.05) {
        console.error('[API/BOLETO] SANIDADE FALHOU: entrada+financiado R$ ' + somaEPCheck.toFixed(2) +
          ' != total da fatura R$ ' + valorTotal.toFixed(2) + ' — emissao BLOQUEADA (dados E+P nao pertencem a esta fatura)');
        return res.json({ success: false, message: 'Dados de entrada/parcelamento (R$ ' + somaEPCheck.toFixed(2) +
          ') nao batem com o total da fatura (R$ ' + valorTotal.toFixed(2) + '). NENHUM boleto emitido — confira Valor de Entrada / Quantidade de Parcelas na fatura.' });
      }
    }

    if (plano.tipo !== 'boleto' || plano.parcelas.length === 0) {
      return res.json({ success: false, message: 'Forma de pagamento nao suportada para boleto: ' + formaPag });
    }

    // === GUARDA: Verificar boleto ativo antes de emitir ===
    var boletoCheck = await checkBoletoAtivo(faturaId, faturaName);
    if (!boletoCheck.podeEmitir) {
      console.warn('[API/BOLETO] Boleto ativo encontrado. Bloqueando emissao.');
      // Postar chatter na fatura para rastreabilidade
      try { await postBoletoBlockedChatter(faturaId, boletoCheck.motivo); } catch(cErr) {}
      return res.json({ success: false, message: boletoCheck.motivo, nosso_numero: boletoCheck.nossoNumero });
    }

    // === DEDUPLICACAO: Lock anti-concorrencia boleto ===
    var boletoLockKey = getBoletoLockKey(faturaId, faturaName);

    // Se tem resultado cacheado (mesma fatura, menos de 90s atras), reusa
    if (_boletoCache[boletoLockKey]) {
      var boletoCached = _boletoCache[boletoLockKey];
      var boletoAge = Date.now() - boletoCached.timestamp;
      if (boletoAge < BOLETO_CACHE_TTL) {
        console.log('[API/BOLETO] REUSANDO resultado cacheado (' + (boletoAge / 1000).toFixed(1) + 's atras) para', boletoLockKey);
        return res.json(boletoCached.response);
      }
      delete _boletoCache[boletoLockKey];
    }

    // Se tem requisicao em curso, espera ela terminar
    if (_boletoLocks[boletoLockKey]) {
      console.log('[API/BOLETO] AGUARDANDO lock existente para', boletoLockKey);
      try {
        var boletoCachedResult = await _boletoLocks[boletoLockKey];
        console.log('[API/BOLETO] Lock liberado, retornando resultado da requisicao original');
        return res.json(boletoCachedResult);
      } catch (boletoLockErr) {
        console.log('[API/BOLETO] Requisicao original falhou, tentando novamente...');
      }
    }

    // Criar lock
    var boletoLockResolve;
    _boletoLocks[boletoLockKey] = new Promise(function(resolve) { boletoLockResolve = resolve; });

    // Auto-limpar lock apos TTL
    setTimeout(function() {
      if (_boletoLocks[boletoLockKey]) {
        console.warn('[API/BOLETO] Lock expirou por TTL para', boletoLockKey);
        delete _boletoLocks[boletoLockKey];
      }
    }, BOLETO_LOCK_TTL);

    var basePayload = {
      cpfCnpjPagador: pag.cpf_cnpj || d.pagador_cpf || '',
      nomePagador: pag.nome || d.pagador_nome || '',
      numeroPedido: limpaNumeroDoc(fat.seu_numero || fat.name || d.fatura_name || ''),
      dataVencimento: dataVencBase,
      logradouro: pag.street || d.pagador_street || '',
      cidade: pag.city || d.pagador_city || '',
      estado: pag.state || d.pagador_state || '',
      cep: pag.zip || d.pagador_zip || ''
    };

    var totalP = plano.parcelas.length;
    // E+P (demanda 8): boletos sobre o VALOR FINANCIADO (vNF - entrada).
    var baseValorPag = (typeof plano.baseValor === 'number' && plano.baseValor > 0) ? plano.baseValor : valorTotal;
    var pagamentos = [];

    for (var i = 0; i < totalP; i++) {
      var parc = plano.parcelas[i];
      var valorParc;
      if (typeof parc.valorFixo === 'number' && parc.valorFixo > 0) {
        // E+P CONFIG: valor exato configurado na fatura pelo financeiro
        valorParc = Math.round(parc.valorFixo * 100) / 100;
      } else {
        valorParc = Math.round((baseValorPag * parc.valor_pct / 100) * 100) / 100;
        if (i === totalP - 1) {
          var soma = 0;
          for (var j = 0; j < totalP - 1; j++) soma += Math.round((baseValorPag * plano.parcelas[j].valor_pct / 100) * 100) / 100;
          valorParc = Math.round((baseValorPag - soma) * 100) / 100;
        }
      }

      // E+P CONFIG: vencimento = data configurada na fatura (YYYY-MM-DD).
      // Fallback: mensal a partir de HOJE (30, 60, 90... dias da emissao).
      var dataVenc = (parc.dataFixa && /^\d{4}-\d{2}-\d{2}$/.test(parc.dataFixa))
        ? parc.dataFixa
        : calcDataVenc(plano.epBaseHoje ? '' : dataVencBase, parc.dias);
      var pPayload = Object.assign({}, basePayload);
      pPayload.valor = valorParc;
      pPayload.dataVencimento = dataVenc;
      pPayload.numeroPedido = basePayload.numeroPedido + (totalP > 1 ? sufixoParcela(parc.numero, totalP) : '');

      var resultado = await emitirBoleto(pPayload);
      var dados = (resultado.dados && resultado.dados.data) ? resultado.dados.data : {};
      var ind = (dados.dado_boleto && dados.dado_boleto.dados_individuais_boleto && dados.dado_boleto.dados_individuais_boleto[0]) || {};
      var qr = dados.dados_qrcode || {};
      var txid = qr.txid || ('BL' + Date.now() + '-' + parc.numero);
      var nossoNumero = ind.numero_nosso_numero || '';

      storeBoleto(txid, {
        txid, nosso_numero: nossoNumero,
        linha_digitavel: ind.numero_linha_digitavel || '',
        codigo_barras: ind.codigo_barras || '',
        data_vencimento: ind.data_vencimento || dataVenc,
        data_emissao: dados.dado_boleto ? dados.dado_boleto.data_emissao : '',
        valor_titulo: ind.valor_titulo || '',
        pix_copia_cola: qr.emv || '',
        qrcode_base64: qr.base64 || '',
        nome_pagador: basePayload.nomePagador,
        cpf_cnpj_pagador: basePayload.cpfCnpjPagador,
        logradouro: basePayload.logradouro,
        cidade: basePayload.cidade,
        estado: basePayload.estado,
        cep: basePayload.cep,
        seu_numero: pPayload.numeroPedido,
        parcela: parc.numero, total_parcelas: totalP
      });

      var vc = parseInt(String(ind.valor_titulo || '0'), 10);

      // URL dinamica baseada no host da requisicao
      var host = req.get('host') || 'localhost:3000';
      var protocol = req.protocol || 'https';

      pagamentos.push({
        tipo: 'boleto', parcela: parc.numero, total_parcelas: totalP,
        nosso_numero: nossoNumero,
        linha_digitavel: ind.numero_linha_digitavel || '',
        codigo_barras: ind.codigo_barras || '',
        pix_copia_cola: qr.emv || '',
        txid: txid,
        valor_titulo: (vc / 100).toFixed(2),
        data_vencimento: ind.data_vencimento || dataVenc,
        pdf_url_txid: protocol + '://' + host + '/api/v1/itau/boletos/pdf/' + txid,
        pdf_url_nn: protocol + '://' + host + '/api/v1/itau/boletos/pdf/nn/' + nossoNumero
      });
    }

    // Gerar PDFs com RETRY + FALLBACK (AJL 28/11/2026 — fix boletos faltantes)
    // Causa raiz: generatePdf(txid) lia de um cache em memoria (Map) que podia
    // nao ter o boleto (renicializacao, race, dados incompletos do Itau). Sem retry,
    // o PDF era empurrado como null e o push Odoo pulava o boleto — só a última
    // parcela chegava. Agora: retry 3x com backoff exponencial + fallback via
    // generatePdfFromFields (gera direto dos campos, sem depender do cache).
    var pdfsBase64 = [];
    for (var i = 0; i < pagamentos.length; i++) {
      var p = pagamentos[i];
      var pdfB64 = null;

      // Estrategia 1: generatePdf do cache em memoria, com retry + backoff
      try {
        var pdfBuf = await retry(function () { return generatePdf(p.txid); }, {
          maxRetries: 3, baseDelay: 1500,
          label: '[API] PDF ' + (i + 1) + '/' + pagamentos.length + ' (cache)',
          shouldRetry: function (err) {
            var msg = String(err && err.message || '');
            // "Boleto expirado" = nao esta no cache — retry pode pegar dados recem-storeBoleto
            // erros de buildPdfBuffer (ex: bwipjs/biblioteca) — retry pode acertar
            return msg.indexOf('Boleto expirado') >= 0 || msg.indexOf('Cannot') >= 0 ||
                   msg.indexOf('undefined') >= 0 || msg.indexOf('null') >= 0;
          }
        });
        pdfB64 = pdfBuf.toString('base64');
        console.log('[API]   PDF', (i + 1) + '/' + pagamentos.length, 'OK via cache (retry)');
      } catch (cacheErr) {
        console.warn('[API]   PDF', (i + 1) + '/' + pagamentos.length, 'cache falhou:', cacheErr.message);
      }

      // Estrategia 2 (fallback): generatePdfFromFields com dados do pagamentos[i]
      // Gera o PDF direto dos campos retornados pelo Itau, sem depender do cache.
      if (!pdfB64) {
        try {
          var dadosFields = {
            txid: p.txid || '',
            nosso_numero: p.nosso_numero || '',
            linha_digitavel: p.linha_digitavel || '',
            codigo_barras: p.codigo_barras || '',
            data_vencimento: p.data_vencimento || '',
            valor_titulo: p.valor_titulo || '0',
            pix_copia_cola: p.pix_copia_cola || '',
            nome_pagador: basePayload.nomePagador || '',
            cpf_cnpj_pagador: basePayload.cpfCnpjPagador || '',
            logradouro: basePayload.logradouro || '',
            cidade: basePayload.cidade || '',
            estado: basePayload.estado || '',
            cep: basePayload.cep || '',
            seu_numero: basePayload.numeroPedido
              ? (basePayload.numeroPedido + (totalP > 1 ? sufixoParcela(p.parcela, totalP) : ''))
              : '',
            parcela: p.parcela || 1,
            total_parcelas: p.total_parcelas || 1,
          };
          var pdfBuf2 = await generatePdfFromFields(dadosFields);
          pdfB64 = pdfBuf2.toString('base64');
          console.log('[API]   PDF', (i + 1) + '/' + pagamentos.length, 'OK via fallback generatePdfFromFields');
        } catch (fbErr) {
          console.error('[API]   PDF', (i + 1) + '/' + pagamentos.length, 'FALHOU (cache + fallback):', fbErr.message);
        }
      }

      pdfsBase64.push(pdfB64); // null se ambas estrategias falharam
    }

    // Push Odoo
    var pushResult = { pushed: false, reason: 'not_called' };
    try {
      pushResult = await pushBoletosToOdoo({
        faturaId, faturaName, boletos: pagamentos, pdfsBase64
      });
    } catch (pushErr) {
      pushResult = { pushed: false, reason: pushErr.message };
    }

    // Push Boleto HTML para o sale.order (campo HTML do Studio)
    // O financeiro gera boleto e o HTML vai para o mesmo campo do PIX no pedido
    if (pushResult.pushed) {
      try {
        var bol0 = pagamentos[0] || {};
        var bolHtmlForSO = bol0.html_boleto || '';
        // Se nao tem html_boleto, construir a partir dos campos
        if (!bolHtmlForSO && pushResult.attachments > 0) {
          // Reusar o HTML que foi gravado no campo x_studio_itau_boletos_html da fatura
          // (pushBoletosToOdoo ja gravou la, aqui so precisamos espelhar no sale.order)
        }
        if (bolHtmlForSO) {
          var soBolResult = await pushBoletoHtmlToSaleOrder({
            faturaId: faturaId, faturaName: faturaName, boletosHtml: bolHtmlForSO
          });
          if (soBolResult.pushed) {
            console.log('[API] Boleto HTML tambem gravado no pedido de venda');
          }
        }
      } catch (soBolErr) {
        console.warn('[API] Nao conseguiu gravar boleto HTML no pedido:', soBolErr.message);
      }
    }

    var boletoResponseData = {
      success: true,
      data: {
        forma_pagamento: formaPag, total_parcelas: totalP,
        valor_total: valorTotal.toFixed(2),
        valor_financiado: baseValorPag.toFixed(2),
        valor_entrada: usaConfigBoletoPagar ? epDadosPagar.entrada.toFixed(2) : '0.00',
        aviso_config: avisoConfigPagar || '',
        fatura_name: faturaName || '(nao informado)',
        fatura_id: faturaId || 0,
        pagamentos: pagamentos,
        odoo_push: pushResult.pushed ? 'OK_' + pushResult.attachments + '_attachments' : 'falhou_' + (pushResult.reason || 'unknown')
      }
    };

    // Cache resultado e liberar lock boleto
    _boletoCache[boletoLockKey] = { timestamp: Date.now(), response: boletoResponseData };
    delete _boletoLocks[boletoLockKey];
    if (boletoLockResolve) boletoLockResolve(boletoResponseData);

    res.json(boletoResponseData);

  } catch (e) {
    console.error('[API] ERRO:', e.message, e.stack);
    // Liberar lock boleto em caso de erro
    var errBolResponse = { success: false, message: e.message };
    delete _boletoLocks[boletoLockKey];
    if (boletoLockResolve) boletoLockResolve(errBolResponse);
    res.json(errBolResponse);
  }
});

// === Lock anti-concorrencia BOLETO ===
// Impede que o Odoo dispare multiplas requisicoes de boleto simultaneas pra mesma fatura
var _boletoLocks = {};   // faturaId/faturaName -> Promise (in-flight)
var _boletoCache = {};   // faturaId/faturaName -> { timestamp, response } (resultado recente)
var BOLETO_LOCK_TTL = 60000;  // 60s - tempo maximo de lock

// === ODOO-SIDE DEDUP (definitivo — sobrevive a restart do Render) ===
// Checa no Odoo se a fatura ja tem x_studio_itau_nosso_numero preenchido.
// Se sim, NAO emite novo boleto — evita triplicacao.
var xmlrpcDedup = require('xmlrpc');
async function checkOdooBoletoExists(faturaName, faturaId) {
  var oc = config.odoo;
  if (!oc || !oc.enabled || !oc.url) return null; // sem Odoo, nao pode checar
  try {
    var base = oc.url.replace(/\/+$/, '');
    var host = base.replace('https://', '').replace('http://', '');
    var common = xmlrpcDedup.createSecureClient({ host: host, path: '/xmlrpc/2/common', port: 443 });
    var models = xmlrpcDedup.createSecureClient({ host: host, path: '/xmlrpc/2/object', port: 443 });

    var uid = await new Promise(function(ok, fail) {
      common.methodCall('authenticate', [oc.db, oc.user, oc.password, {}], function(e, r) {
        if (e || !r) fail(e || new Error('auth failed')); else ok(r);
      });
    });

    // Search by name or ID
    var domain;
    if (faturaId && faturaId > 0) {
      domain = [['id', '=', faturaId]];
    } else if (faturaName) {
      domain = [['name', '=', faturaName], ['move_type', '=', 'out_invoice']];
    } else {
      return null;
    }

    var ids = await new Promise(function(ok, fail) {
      models.methodCall('execute_kw', [oc.db, uid, oc.password, 'account.move', 'search', [domain], {limit: 1}], function(e, r) {
        if (e) fail(e); else ok(r);
      });
    });

    if (!ids || !ids.length) return null;

    var records = await new Promise(function(ok, fail) {
      models.methodCall('execute_kw', [oc.db, uid, oc.password, 'account.move', 'read', [ids, ['x_studio_itau_nosso_numero', 'x_studio_boleto_cancelado']]], function(e, r) {
        if (e) fail(e); else ok(r);
      });
    });

    if (records && records[0]) {
      var nn = records[0].x_studio_itau_nosso_numero || '';
      var canceled = records[0].x_studio_boleto_cancelado || false;
      if (nn && !canceled) {
        console.log('[ODOO-DEDUP] Fatura ' + (faturaName || faturaId) + ' JA TEM boleto: NN=' + nn + ' — PULANDO emissao');
        return { nosso_numero: nn, id: records[0].id };
      }
    }
    return null; // no existing boleto
  } catch (err) {
    console.warn('[ODOO-DEDUP] Erro ao checar Odoo (nao bloqueia emissao):', err.message);
    return null;
  }
}
var BOLETO_CACHE_TTL = 120000; // 120s - reusa resultado se Odoo reenviar

/**
 * POST /api/v1/itau/gerar - Simplificado para Odoo Server Actions
 * COM dedup/lock: se a mesma fatura ja tem boleto emitido recentemente, reusa o resultado
 */
router.post('/gerar', async function(req, res) {
  var gerarBolLockKey = null;
  var gerarLockResolve = null;

  try {
    var formaPag = req.body.forma_pagamento || '';
    var fatName = req.body.fatura_name || '';
    // AJL: valor = vNF (amount_total) — igual NF (so faturas 'NFe ...')
    var fatValor = await corrigirValorComIpi(fatName, parseInt(req.body.fatura_id || req.body.invoice_id) || 0, parseFloat(req.body.fatura_valor) || 0);
    var fatVenc = req.body.fatura_vencimento || '';

    // === DEDUPLICACAO BOLETO: verificar se ja tem requisicao em curso ou resultado recente ===
    var isPix = formaPag.trim().toUpperCase().indexOf('PIX') === 0;
    if (!isPix && fatName) {
      var boletoLockKey = fatName;

      // === ODOO-SIDE DEDUP (definitivo — funciona mesmo apos restart do Render) ===
      var odooExisting = await checkOdooBoletoExists(fatName, 0);
      if (odooExisting) {
        console.log('[API/GERAR] ODOO-DEDUP: Fatura', fatName, 'ja tem boleto NN=' + odooExisting.nosso_numero + ' — PULANDO');
        var dedupResp = 'OK|0\nDEDUP|NN=' + odooExisting.nosso_numero;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.send(dedupResp);
      }

      // Se tem resultado cacheado (mesma fatura, menos de 120s atras), reusa
      if (_boletoCache[boletoLockKey]) {
        var cached = _boletoCache[boletoLockKey];
        var age = Date.now() - cached.timestamp;
        if (age < BOLETO_CACHE_TTL) {
          console.log('[API/GERAR] REUSANDO boleto cacheado (' + (age / 1000).toFixed(1) + 's atras) para', boletoLockKey);
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          return res.send(cached.response);
        }
        delete _boletoCache[boletoLockKey];
      }
      // Se tem requisicao em curso, espera ela terminar
      if (_boletoLocks[boletoLockKey]) {
        console.log('[API/GERAR] AGUARDANDO lock boleto existente para', boletoLockKey);
        try {
          var cachedResult = await _boletoLocks[boletoLockKey];
          console.log('[API/GERAR] Lock boleto liberado, retornando resultado da requisicao original');
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          return res.send(cachedResult);
        } catch (lockErr) {
          console.log('[API/GERAR] Requisicao boleto original falhou, tentando novamente...');
        }
      }
    }
    var pagNome = req.body.pagador_nome || '';
    var pagCpf = req.body.pagador_cpf || '';
    var pagStreet = req.body.pagador_street || '';
    var pagCity = req.body.pagador_city || '';
    var pagState = req.body.pagador_state || '';
    var pagZip = req.body.pagador_zip || '';
    var gerarFaturaId = parseInt(req.body.fatura_id || req.body.invoice_id) || 0;

    // Criar lock boleto (para dedup)
    var _boletoLockResolve;
    if (!isPix && fatName) {
      _boletoLocks[boletoLockKey] = new Promise(function(resolve) { _boletoLockResolve = resolve; });
    }

    // === PIX ===
    if (formaPag.trim().toUpperCase().indexOf('PIX') === 0) {
      console.log('[API/GERAR] PIX detectado:', formaPag, '| Valor:', fatValor);
      try {
        var devedor = buildDevedorFromDoc(pagNome, pagCpf);
        if (!devedor && pagNome) {
          console.warn('[API/GERAR] PIX: pagador com nome mas sem CPF/CNPJ valido, criando PIX sem devedor');
        }
        var pixResult = await criarCobrancaPix({
          valor: fatValor,
          devedor: devedor,
          solicitacaoPagador: fatName || '',
          expiracao: 86400, // 24h
        });
        var pixTxid = pixResult.txid || '';
        var pixCopiaCola = pixResult.pixCopiaECola || '';
        console.log('[API/GERAR] PIX criado: TXID=' + pixTxid);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send('OK|1\nTXID=' + pixTxid + '|PIX=' + pixCopiaCola + '|VD=' + fatValor.toFixed(2));
      } catch (pixErr) {
        console.error('[API/GERAR] PIX ERRO:', pixErr.message);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send('ERRO|PIX: ' + (pixErr.message || 'Erro desconhecido'));
      }
      return;
    }

    // === ENTRADA + PARCELAMENTO (demanda 8) + PARCELAS EDITAVEIS para TODAS as
    // formas com boleto (demanda 22/10) — mesma regra do /pagar ===
    var upGerar = formaPag.trim().toUpperCase();
    var isEntradaParcelada = upGerar.indexOf('ENTRADA') >= 0 && upGerar.indexOf('PARCEL') >= 0;
    var usaConfigBoleto = upGerar.indexOf('BOL') >= 0 || upGerar.indexOf('ENTRADA') >= 0;
    var epDados = { entrada: 0, qtdParcelas: 0, financiado: fatValor };
    if (usaConfigBoleto) {
      epDados = await lerFaturaEntradaParcelamento(fatName, gerarFaturaId, fatValor);
    }

    // === BOLETO ===
    var plano = parseFormaPagamento(formaPag);
    if (isEntradaParcelada || usaConfigBoleto) {
      // E+P / formas com boleto: N boletos do VALOR FINANCIADO (vNF - entrada).
      // A entrada nao vira boleto — e paga a vista na emissao.
      // Se o financeiro configurou data/valor por parcela na fatura
      // (x_fatura.parcela), usa a CONFIGURACAO; senao mantem o plano do parse.
      var planoCfgGerar = aplicarConfigBoleto(plano, epDados);
      if (planoCfgGerar) {
        plano = planoCfgGerar.plano;
        if (planoCfgGerar.aviso) console.warn('[API/GERAR] AVISO CONFIG: ' + planoCfgGerar.aviso);
        console.log('[API/GERAR] ' + plano.parcelas.length + ' boleto(s) do FINANCIADO R$ ' + epDados.financiado.toFixed(2) +
          ' (entrada R$ ' + epDados.entrada.toFixed(2) +
          (epDados.parcelasConfig ? ', CONFIG do financeiro' : ', 30/60/90 auto') + ')');
      }
    }
    if (plano.tipo !== 'boleto' || plano.parcelas.length === 0) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send('ERRO|Forma de pagamento nao suportada: ' + formaPag);
      return;
    }

    // === GUARDA DE SANIDADE (incidente 23/10 — 4 boletos errados) — igual /pagar ===
    var epTemDadosGerar = epDados && ((parseFloat(epDados.entrada) || 0) > 0 ||
      (parseInt(epDados.qtdParcelas) || 0) > 0 ||
      (epDados.parcelasConfig && epDados.parcelasConfig.length));
    if (epTemDadosGerar && fatValor > 0) {
      var somaEPGerar = Math.round(((parseFloat(epDados.financiado) || 0) + (parseFloat(epDados.entrada) || 0)) * 100) / 100;
      if (Math.abs(somaEPGerar - fatValor) > 0.05) {
        console.error('[API/GERAR] SANIDADE FALHOU: entrada+financiado R$ ' + somaEPGerar.toFixed(2) +
          ' != total da fatura R$ ' + fatValor.toFixed(2) + ' — emissao BLOQUEADA');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send('ERRO|Dados de entrada/parcelamento (R$ ' + somaEPGerar.toFixed(2) + ') nao batem com o total da fatura (R$ ' + fatValor.toFixed(2) + '). NENHUM boleto emitido.');
        return;
      }
    }

    // === GUARDA: Verificar boleto ativo antes de emitir ===
    var boletoCheckGerar = await checkBoletoAtivo(gerarFaturaId, fatName);
    if (!boletoCheckGerar.podeEmitir) {
      console.warn('[API/GERAR] Boleto ativo encontrado. Bloqueando emissao.');
      // Postar chatter na fatura para rastreabilidade
      try { await postBoletoBlockedChatter(gerarFaturaId, boletoCheckGerar.motivo); } catch(cErr) {}
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send('ERRO|' + boletoCheckGerar.motivo);
      return;
    }

    // === DEDUPLICACAO: Lock anti-concorrencia boleto ===
    // (Antes so existia no /pagar; agora tambem no /gerar para evitar
    //  duplicacao por cliques multiplos no Odoo Server Action)
    gerarBolLockKey = getBoletoLockKey(gerarFaturaId, fatName);

    // Se tem resultado cacheado (mesma fatura, menos de 90s atras), reusa
    if (_boletoCache[gerarBolLockKey]) {
      var gerarCached = _boletoCache[gerarBolLockKey];
      var gerarAge = Date.now() - gerarCached.timestamp;
      if (gerarAge < BOLETO_CACHE_TTL) {
        console.log('[API/GERAR] REUSANDO resultado cacheado (' + (gerarAge / 1000).toFixed(1) + 's atras) para', gerarBolLockKey);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(gerarCached.response);
        return;
      }
      delete _boletoCache[gerarBolLockKey];
    }

    // Se tem requisicao em curso, espera ela terminar
    if (_boletoLocks[gerarBolLockKey]) {
      console.log('[API/GERAR] AGUARDANDO lock existente para', gerarBolLockKey);
      try {
        var gerarCachedResult = await _boletoLocks[gerarBolLockKey];
        console.log('[API/GERAR] Lock liberado, retornando resultado da requisicao original');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(gerarCachedResult);
        return;
      } catch (gerarLockErr) {
        console.log('[API/GERAR] Requisicao original falhou, tentando novamente...');
      }
    }

    // Criar lock
    _boletoLocks[gerarBolLockKey] = new Promise(function(resolve) { gerarLockResolve = resolve; });

    // Auto-limpar lock apos TTL
    setTimeout(function() {
      if (_boletoLocks[gerarBolLockKey]) {
        console.warn('[API/GERAR] Lock expirou por TTL para', gerarBolLockKey);
        delete _boletoLocks[gerarBolLockKey];
      }
    }, BOLETO_LOCK_TTL);

    var basePayload = {
      cpfCnpjPagador: pagCpf, nomePagador: pagNome, numeroPedido: limpaNumeroDoc(fatName),
      dataVencimento: fatVenc, logradouro: pagStreet, cidade: pagCity,
      estado: pagState, cep: pagZip
    };

    var totalP = plano.parcelas.length;
    // E+P (demanda 8): boletos sobre o VALOR FINANCIADO (vNF - entrada).
    // Demais formas: vNF total (comportamento atual).
    var baseValorBol = (typeof plano.baseValor === 'number' && plano.baseValor > 0) ? plano.baseValor : fatValor;
    var lines = ['OK|' + totalP];

    for (var i = 0; i < totalP; i++) {
      var parc = plano.parcelas[i];
      var valorParc;
      if (typeof parc.valorFixo === 'number' && parc.valorFixo > 0) {
        // E+P CONFIG: valor exato configurado na fatura pelo financeiro
        valorParc = Math.round(parc.valorFixo * 100) / 100;
      } else {
        valorParc = Math.round((baseValorBol * parc.valor_pct / 100) * 100) / 100;
        if (i === totalP - 1) {
          var soma = 0;
          for (var j = 0; j < totalP - 1; j++) soma += Math.round((baseValorBol * plano.parcelas[j].valor_pct / 100) * 100) / 100;
          valorParc = Math.round((baseValorBol - soma) * 100) / 100;
        }
      }

      // E+P CONFIG: vencimento = data configurada na fatura (YYYY-MM-DD).
      // Fallback: mensal a partir de HOJE (30, 60, 90... dias da emissao).
      // Demais formas: mantem a base fatura_vencimento do Odoo.
      var dataVenc = (parc.dataFixa && /^\d{4}-\d{2}-\d{2}$/.test(parc.dataFixa))
        ? parc.dataFixa
        : calcDataVenc(plano.epBaseHoje ? '' : fatVenc, parc.dias);
      var pPayload = Object.assign({}, basePayload);
      pPayload.valor = valorParc;
      pPayload.dataVencimento = dataVenc;
      pPayload.numeroPedido = limpaNumeroDoc(fatName) + (totalP > 1 ? sufixoParcela(parc.numero, totalP) : '');

      var resultado = await emitirBoleto(pPayload);
      var dados = (resultado.dados && resultado.dados.data) ? resultado.dados.data : {};
      var ind = (dados.dado_boleto && dados.dado_boleto.dados_individuais_boleto && dados.dado_boleto.dados_individuais_boleto[0]) || {};
      var qr = dados.dados_qrcode || {};
      var txid = qr.txid || ('BL' + Date.now() + '-' + parc.numero);
      var nossoNumero = ind.numero_nosso_numero || '';

      storeBoleto(txid, {
        txid, nosso_numero: nossoNumero,
        linha_digitavel: ind.numero_linha_digitavel || '',
        codigo_barras: ind.codigo_barras || '',
        data_vencimento: ind.data_vencimento || dataVenc,
        data_emissao: dados.dado_boleto ? dados.dado_boleto.data_emissao : '',
        valor_titulo: ind.valor_titulo || '',
        pix_copia_cola: qr.emv || '',
        qrcode_base64: qr.base64 || '',
        nome_pagador: pagNome, cpf_cnpj_pagador: pagCpf,
        logradouro: pagStreet, cidade: pagCity, estado: pagState, cep: pagZip,
        seu_numero: pPayload.numeroPedido, parcela: parc.numero, total_parcelas: totalP
      });

      var pdfBuf = await generatePdf(txid);
      var pdfB64 = pdfBuf.toString('base64');
      var vc = parseInt(String(ind.valor_titulo || '0'), 10);

      lines.push(
        'NN=' + nossoNumero + '|TXID=' + txid +
        '|VD=' + (vc / 100).toFixed(2) + '|VC=' + (ind.data_vencimento || dataVenc) +
        '|LD=' + (ind.numero_linha_digitavel || '') + '|PIX=' + (qr.emv || '') +
        '|B64=' + pdfB64
      );
    }

    var gerarResult = lines.join('\n');

    // Cache resultado e liberar lock
    _boletoCache[gerarBolLockKey] = { timestamp: Date.now(), response: gerarResult };
    delete _boletoLocks[gerarBolLockKey];
    if (gerarLockResolve) gerarLockResolve(gerarResult);

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(gerarResult);
  } catch (e) {
    console.error('[API/GERAR] ERRO:', e.message);
    // Liberar lock em caso de erro
    var errGerarResult = 'ERRO|' + e.message;
    if (gerarBolLockKey) {
      delete _boletoLocks[gerarBolLockKey];
      if (gerarLockResolve) gerarLockResolve(errGerarResult);
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(errGerarResult);
  }
});

// === CANCELAR COBRANCA PIX (caso S03464: PIX com valor errado ficou ATIVA 24h) ===
// POST /api/v1/itau/pix/cancelar  body: { txid }
router.post('/pix/cancelar', apiKeyAuth, async function(req, res) {
  try {
    var txidC = String(req.body.txid || '').trim().toUpperCase();
    if (!txidC || !/^[A-Z0-9]{25,32}$/.test(txidC)) {
      return res.status(400).json({ success: false, message: 'txid obrigatorio (25-32 alfanumerico)' });
    }
    console.log('[API/PIX-CANCELAR] Cancelando cobranca PIX:', txidC);
    var resultadoC = await cancelarCobrancaPix(txidC);
    res.json({ success: true, message: 'PIX cancelado com sucesso', txid: txidC, status: resultadoC.status, dados: resultadoC });
  } catch (errC) {
    console.error('[API/PIX-CANCELAR] ERRO:', errC.message || errC);
    res.status(errC.status || 500).json({ success: false, message: 'Erro ao cancelar PIX: ' + (errC.message || 'desconhecido'), detail: errC.detail });
  }
});

/**
 * POST /api/v1/itau/regen
 */
router.post('/regen', async function(req, res) {
  try {
    var nn = req.body.nosso_numero || '';
    var ld = req.body.linha_digitavel || '';
    var cb = req.body.codigo_barras || '';
    var pix = req.body.pix_copia_cola || '';
    var vd = req.body.valor_titulo || '';
    var vc = req.body.data_vencimento || '';
    var pn = req.body.nome_pagador || '';
    var pc = req.body.cpf_cnpj_pagador || '';
    var sn = req.body.seu_numero || nn;
    var parc = req.body.parcela || '';
    var tp = req.body.total_parcelas || '';

    if (!nn && !ld) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send('ERRO|Campos obrigatorios: nosso_numero ou linha_digitavel');
      return;
    }

    var dados = {
      nosso_numero: nn, linha_digitavel: ld, codigo_barras: cb,
      pix_copia_cola: pix, valor_titulo: vd, data_vencimento: vc,
      nome_pagador: pn, cpf_cnpj_pagador: pc, seu_numero: sn,
      parcela: parc ? parseInt(parc) : 0, total_parcelas: tp ? parseInt(tp) : 0,
    };

    var pdfBuf = await generatePdfFromFields(dados);
    var b64 = pdfBuf.toString('base64');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send('OK|' + b64);
  } catch(e) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send('ERRO|' + e.message);
  }
});

// === PIX: handler para /pagar ===
async function handlePix(req, res, d) {
  var fat = d.fatura || {};
  var faturaName = fat.name || fat.seu_numero || d.fatura_name || '';
  var faturaId = (fat.id || d.fatura_id) ? parseInt(String(fat.id || d.fatura_id)) : 0;
  // AJL: valor do PIX = vNF (amount_total) — igual NF, a vista ou parcelado
  var valorTotal = await corrigirValorComIpi(faturaName, faturaId, parseFloat(fat.valor_nominal || d.fatura_valor) || 0);
  var pag = d.pagador || {};
  var pagNome = pag.nome || d.pagador_nome || '';
  var pagCpf = pag.cpf_cnpj || d.pagador_cpf || '';

  console.log('[API/PIX] Fatura:', faturaName, '| Valor:', valorTotal);

  if (valorTotal <= 0) {
    return res.json({ success: false, message: 'Valor invalido para PIX' });
  }

  // === DEDUPLICACAO: verificar se ja tem requisicao em curso ou resultado recente ===
  var lockKey = getPixLockKey(faturaId, faturaName);

  // Se tem resultado cacheado (mesma fatura, menos de 60s atras), reusa
  if (_pixCache[lockKey]) {
    var cached = _pixCache[lockKey];
    var age = Date.now() - cached.timestamp;
    if (age < PIX_CACHE_TTL) {
      console.log('[API/PIX] REUSANDO resultado cacheado (' + (age / 1000).toFixed(1) + 's atras) para', lockKey);
      return res.json(cached.response);
    }
    delete _pixCache[lockKey];
  }

  // Se tem requisicao em curso, espera ela terminar
  if (_pixLocks[lockKey]) {
    console.log('[API/PIX] AGUARDANDO lock existente para', lockKey);
    try {
      var cachedResult = await _pixLocks[lockKey];
      console.log('[API/PIX] Lock liberado, retornando resultado da requisicao original');
      return res.json(cachedResult);
    } catch (lockErr) {
      console.log('[API/PIX] Requisicao original falhou, tentando novamente...');
    }
  }

  // Criar lock
  var lockResolve;
  _pixLocks[lockKey] = new Promise(function(resolve) { lockResolve = resolve; });

  // Auto-limpar lock apos TTL
  setTimeout(function() {
    if (_pixLocks[lockKey]) {
      console.warn('[API/PIX] Lock expirou por TTL para', lockKey);
      delete _pixLocks[lockKey];
    }
  }, PIX_LOCK_TTL);

  try {
    var devedor = buildDevedorFromDoc(pagNome, pagCpf);
    if (!devedor && pagNome) {
      console.warn('[API/PIX] Pagador com nome mas sem CPF/CNPJ valido, criando PIX sem devedor');
    }
    var pixResult = await criarCobrancaPix({
      valor: valorTotal,
      devedor: devedor,
      solicitacaoPagador: faturaName || '',
      expiracao: 86400,
    });

    console.log('[API/PIX] PIX criado: TXID=' + (pixResult.txid || 'N/A'));

    var pixCopiaCola = pixResult.pixCopiaECola || '';
    var qrcodeBase64 = '';
    var htmlPix = '';

    // Gerar QR code a partir do pixCopiaECola (bwip-js v4 e async)
    if (pixCopiaCola) {
      try {
        var qrPng = await bwipjs.toBuffer({
          bcid: 'qrcode',
          text: pixCopiaCola,
          scale: 5,
          width: 12,
          height: 12,
        });
        qrcodeBase64 = 'data:image/png;base64,' + qrPng.toString('base64');
        console.log('[API/PIX] QR code gerado:', (qrPng.length / 1024).toFixed(1) + 'KB');
      } catch (qrErr) {
        console.error('[API/PIX] Erro ao gerar QR code:', qrErr.message);
      }
    }

    // Montar HTML para o campo Odoo
    var valorFmt = 'R$ ' + valorTotal.toFixed(2).replace('.', ',');
    htmlPix = '<div style="text-align:center; font-family:Arial,sans-serif; padding:10px;">' +
      '<div style="font-size:18px; font-weight:bold; color:#333; margin-bottom:8px;">PIX</div>' +
      '<div style="font-size:14px; color:#666; margin-bottom:12px;">' + faturaName + ' - ' + valorFmt + '</div>' +
      (qrcodeBase64 ? '<img src="' + qrcodeBase64 + '" style="width:200px; height:200px; margin:0 auto 12px auto; display:block;" />' : '') +
      (pixCopiaCola ? '<div style="font-size:10px; color:#999; word-break:break-all; max-width:400px; margin:0 auto; line-height:1.4;">' + pixCopiaCola + '</div>' : '') +
      '</div>';

    // Montar responseData ANTES do push (responde pro Odoo imediatamente)
    var responseData = {
      success: true,
      data: {
        forma_pagamento: 'PIX',
        total_parcelas: 1,
        valor_total: valorTotal.toFixed(2),
        fatura_name: faturaName || '(nao informado)',
        fatura_id: faturaId || 0,
        pagamentos: [{
          tipo: 'pix',
          parcela: 1,
          total_parcelas: 1,
          valor_titulo: valorTotal.toFixed(2),
          txid: pixResult.txid || '',
          pix_copia_cola: pixCopiaCola,
          qrcode_base64: qrcodeBase64,
          html_pix: htmlPix,
        }],
        odoo_push: 'pending',
      },
    };

    // Cache resultado e liberar lock
    _pixCache[lockKey] = { timestamp: Date.now(), response: responseData };
    delete _pixLocks[lockKey];
    lockResolve(responseData);

    // Responde pro Odoo IMEDIATAMENTE (o modulo Odoo grava os campos)
    res.json(responseData);

    // Push PIX para sale.order (async, nao bloqueia a resposta)
    // Grava PIX Copia e Cola e HTML nos campos Studio do pedido de venda
    try {
      var soPixResult = await pushPixToSaleOrder({
        faturaId: faturaId,
        faturaName: faturaName,
        pixCopiaCola: pixCopiaCola,
        htmlPix: htmlPix,
        txid: pixResult.txid || '',
        valor: valorTotal.toFixed(2),
      });
      if (soPixResult.pushed) {
        console.log('[API/PIX] PIX tambem gravado no pedido de venda:', soPixResult.sale_order_name);
      }
    } catch (soPixErr) {
      console.warn('[API/PIX] Nao conseguiu gravar PIX no pedido de venda:', soPixErr.message);
    }
  } catch (err) {
    console.error('[API/PIX] ERRO:', err.message);
    var errResponse = { success: false, message: 'Erro ao criar PIX: ' + (err.message || 'Erro desconhecido') };
    delete _pixLocks[lockKey];
    lockResolve(errResponse);
    res.json(errResponse);
  }
}

// === PIX: consultar status ===
router.get('/pix/status/:txid', async function(req, res) {
  try {
    var txid = req.params.txid;
    console.log('[API/PIX-STATUS] Consultando:', txid);
    var resultado = await consultarCobrancaPix(txid);
    var status = resultado.status || 'ATIVA';
    var pago = status === 'CONCLUIDA';
    res.json({
      success: true,
      txid: txid,
      status: status,
      situacao: pago ? 'pago' : 'pendente',
      valor: resultado.valor ? resultado.valor.original : null,
      pixCopiaECola: resultado.pixCopiaECola || '',
    });
  } catch (err) {
    console.error('[API/PIX-STATUS] ERRO:', err.message);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// === CANCELAR BOLETO ===
// POST /api/v1/itau/cancelar
// Body: { nosso_numero: string }
// Cancela um boleto no Itau (baixa por cancelamento)
router.post('/cancelar', apiKeyAuth, async function(req, res) {
  try {
    var nnRaw = String(req.body.nosso_numero || '').trim();
    if (!nnRaw) {
      return res.status(400).json({ success: false, message: 'nosso_numero obrigatorio' });
    }
    // === AJL 28/11/2026: cancelamento MULTI-BOLETO ===
    // Regra do Marcus: uma fatura pode ter VARIOS boletos emitidos e o
    // cancelamento precisa baixar TODOS. Aceita 'NN1 | NN2 | NN3'
    // (mesmo formato de x_studio_itau_nosso_numero no Odoo).
    var lista = nnRaw.split('|').map(function(s) { return s.trim(); }).filter(Boolean);
    if (lista.length === 0) {
      return res.status(400).json({ success: false, message: 'nosso_numero invalido' });
    }
    // SMART (29/10/2026): TXID de PIX = 25-26 alfanumerico maiusculo (ex. 02B8E53F747D4D73B44CE89C05)
    // nao e nosso numero de boleto — roteia p/ cancelamento de cobranca PIX
    if (lista.length === 1 && /^[A-Z0-9]{25,26}$/.test(lista[0].toUpperCase())) {
      console.log('[API/CANCELAR] TXID PIX detectado em /cancelar:', lista[0]);
      var resPix = await cancelarCobrancaPix(lista[0].trim().toUpperCase());
      return res.json({ success: true, message: 'PIX cancelado com sucesso', tipo: 'pix', dados: resPix });
    }
    console.log('[API/CANCELAR] Cancelando', lista.length, 'boleto(s):', lista.join(', '));
    var resultados = [];
    for (var i = 0; i < lista.length; i++) {
      try {
        var resultado = await cancelarBoleto(lista[i]);
        resultados.push({ nn: lista[i], ok: true, metodo: resultado.metodo, idBoleto: resultado.idBoleto || undefined, dados: resultado.dados });
      } catch (errNN) {
        console.error('[API/CANCELAR] Falha NN ' + lista[i] + ':', errNN.message);
        resultados.push({ nn: lista[i], ok: false, erro: errNN.message });
      }
    }
    var okCount = resultados.filter(function(r) { return r.ok; }).length;
    if (okCount === resultados.length) {
      // Compat: single-NN mantem as chaves de antes (metodo/idBoleto no topo)
      return res.json({
        success: true,
        message: okCount + ' boleto(s) cancelado(s) com sucesso',
        metodo: resultados[0].metodo,
        idBoleto: resultados[0].idBoleto,
        resultados: resultados,
      });
    }
    var falhaCount = resultados.length - okCount;
    var hint = 'Cash Management API pode requerer credenciais separadas (clientId/cert) distintas do BoleCode/PIX. Verifique com o Itau se o escopo cash_management esta habilitado no seu registro.';
    return res.status(okCount > 0 ? 207 : 500).json({
      success: okCount > 0,
      partial: okCount > 0 && falhaCount > 0,
      message: okCount + ' cancelado(s), ' + falhaCount + ' falha(s)',
      resultados: resultados,
      hint: okCount === 0 ? hint : undefined,
    });
  } catch (err) {
    console.error('[API/CANCELAR] ERRO:', err.message);
    // Retorna detalhes do erro para diagnostico
    res.status(500).json({ success: false, message: 'Erro ao cancelar boleto: ' + err.message, hint: 'Cash Management API pode requerer credenciais separadas (clientId/cert) distintas do BoleCode/PIX. Verifique com o Itau se o escopo cash_management esta habilitado no seu registro.' });
  }
});

// GET /api/v1/itau/cancelar/web?odoo_id=XXX
// Le resposta_json do Odoo, cancela boletos no Itau, posta resultado no chatter e redireciona de volta
router.get('/cancelar/web', async function(req, res) {
  var odooId = req.query.odoo_id || '';
  var oc = config.odoo;
  var returnUrl = (oc && oc.url ? oc.url.replace(/\/+$/, '') : '') + '/web#id=' + odooId + '&model=account.move&view_type=form';

  function odooRpc(model, method, args, kwargs) {
    var xmlrpc = require('xmlrpc');
    var base = oc.url.replace(/\/+$/, '');
    var host = base.replace('https://', '');
    var commonCli = xmlrpc.createSecureClient({ host: host, path: '/xmlrpc/2/common', port: 443 });
    var modelsCli = xmlrpc.createSecureClient({ host: host, path: '/xmlrpc/2/object', port: 443 });
    return new Promise(function(ok, fail) {
      commonCli.methodCall('authenticate', [oc.db, oc.user, oc.password, {}], function(e, uid) {
        if (e || !uid) return fail(e || new Error('auth failed'));
        var params = [oc.db, uid, oc.password, model, method, args || []];
        if (kwargs) params.push(kwargs);
        modelsCli.methodCall('execute_kw', params, function(e2, r) {
          if (e2) fail(e2); else ok(r);
        });
      });
    });
  }

  function postChatter(recordId, bodyHtml) {
    return odooRpc('mail.message', 'create', [{
      model: 'account.move',
      res_id: parseInt(recordId),
      body: bodyHtml,
      message_type: 'comment',
    }]);
  }

  if (!odooId || !oc || !oc.enabled || !oc.url || !oc.db || !oc.user || !oc.password) {
    // DEBUG 28/11: motivo no corpo em vez de redirect silencioso (temporario)
    var miss = ['odooId','oc','enabled','url','db','user','password'].filter(function(k){
      if (k==='odooId') return !odooId;
      if (k==='oc') return !oc;
      return !oc || !oc[k];
    }).join(', ');
    return res.status(500).send('CANCELAR-WEB DEBUG: config ausente -> ' + miss);
  }

  try {
    var nossoNumeros = [];
    console.log('[CANCELAR-WEB] Lendo resposta_json da fatura ID:', odooId);
    var fields = await odooRpc('account.move', 'read', [[parseInt(odooId)], ['x_studio_itau_resposta_json']]);
    var rawJson = '';
    if (fields && fields[0] && fields[0].x_studio_itau_resposta_json) {
      rawJson = fields[0].x_studio_itau_resposta_json;
    }
    if (!rawJson) {
      await postChatter(odooId, '<b>Cancelar Boleto</b><br/><span style="color:red">Fatura nao possui dados de boleto.</span>');
      return res.redirect(returnUrl);
    }

    var jsonStr = rawJson.replace(/'/g, '"').replace(/True/g, 'true').replace(/False/g, 'false').replace(/None/g, 'null');
    var data = JSON.parse(jsonStr);
    var pagamentos = data.pagamentos || [];
    if (pagamentos.length === 0) {
      await postChatter(odooId, '<b>Cancelar Boleto</b><br/><span style="color:red">Nenhum pagamento encontrado.</span>');
      return res.redirect(returnUrl);
    }
    for (var i = 0; i < pagamentos.length; i++) {
      if (pagamentos[i].nosso_numero) nossoNumeros.push(pagamentos[i].nosso_numero);
    }
    if (nossoNumeros.length === 0) {
      await postChatter(odooId, '<b>Cancelar Boleto</b><br/><span style="color:red">Nenhum nosso numero encontrado.</span>');
      return res.redirect(returnUrl);
    }

    console.log('[CANCELAR-WEB] Cancelando', nossoNumeros.length, 'boleto(s):', nossoNumeros.join(', '));
    var resultados = [];
    for (var i = 0; i < nossoNumeros.length; i++) {
      try {
        await cancelarBoleto(nossoNumeros[i]);
        resultados.push({ nn: nossoNumeros[i], ok: true });
      } catch (err) {
        resultados.push({ nn: nossoNumeros[i], ok: false, erro: err.message });
      }
    }

    var sucesso = resultados.filter(function(r) { return r.ok; }).length;
    var falha = resultados.filter(function(r) { return !r.ok; }).length;
    var chatBody = '<b>Cancelar Boleto</b><br/>';
    if (falha === 0) {
      chatBody += '<span style="color:green">' + sucesso + ' boleto(s) cancelado(s) com sucesso no Itau.</span>';
    } else if (sucesso === 0) {
      chatBody += '<span style="color:red">Falha ao cancelar todos os boletos:</span><br/>';
      for (var i = 0; i < resultados.length; i++) chatBody += 'NN ' + resultados[i].nn + ': ' + resultados[i].erro + '<br/>';
    } else {
      chatBody += '<span style="color:orange">' + sucesso + ' cancelado(s), ' + falha + ' falha(s):</span><br/>';
      for (var i = 0; i < resultados.length; i++) {
        if (!resultados[i].ok) chatBody += 'NN ' + resultados[i].nn + ': ' + resultados[i].erro + '<br/>';
      }
    }
    chatBody += '<br/><small>NN: ' + nossoNumeros.join(', ') + '</small>';

    // AJL 28/11: respostas do Itau podem vir com HTML/bytes nao-XML (WAF,
    // pagina de erro) e quebram a serializacao XML-RPC do chatter (Odoo
    // responde pagina HTML -> "Unknown XML-RPC tag TITLE"). Sanitiza.
    chatBody = chatBody.replace(/[^\x20-\x7E\u00A0-\u00FF]/g, ' ').substring(0, 1800);

    await postChatter(odooId, chatBody);

    // === AJL 28/11/2026: so marca cancelado no Odoo se TODOS os boletos ===
    // Antes: marcava x_studio_boleto_cancelado=true mesmo com falha (caso
    // NFe 00074548/NN 78668645: baixa 403 no Itau e flag marcado — com o
    // boleto vivo no banco, o checkBoletoAtivo deixaria emitir outro =
    // risco de pagamento duplo). Agora: flag so com baixa total confirmada.
    if (falha === 0) {
      try {
        await odooRpc('account.move', 'write', [[parseInt(odooId)], { 'x_studio_boleto_cancelado': true, 'x_studio_itau_situacao': 'cancelado' }]);
      } catch (wErr) {
        console.warn('[CANCELAR-WEB] Aviso:', wErr.message);
      }
    }

    res.redirect(returnUrl);
  } catch (err) {
    console.error('[CANCELAR-WEB] ERRO:', err.message);
    // DEBUG 28/11: erro + o chatBody que falhou (se existir) no corpo, p/ ver
    // a resposta do Itau mesmo quando o chatter nao sobe (temporario)
    var dbg = 'CANCELAR-WEB ERRO: ' + err.message;
    if (typeof chatBody !== 'undefined') dbg += '\n\nCHATBODY:\n' + chatBody;
    dbg += '\nSTACK:\n' + (err.stack || '');
    return res.status(500).send(dbg.replace(/[^\x20-\x7E\u00A0-\u00FF\n]/g, ' '));
  }
});

// === CHECKOUT DE CARTAO ===
var checkoutPage = require('../views/checkout-page');
var linkPagService = require('../services/itau-link-pagamento');

// GET /api/v1/itau/checkout/:orderId - Pagina de pagamento
router.get('/checkout/:orderId', function(req, res) {
  var order = linkPagService.consultarPedido(req.params.orderId);
  if (!order) {
    res.status(404).send('Pedido nao encontrado ou expirado');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(checkoutPage.checkoutHtml(order));
});

// POST /api/v1/itau/checkout/:orderId/pay - Processar pagamento
router.post('/checkout/:orderId/pay', async function(req, res) {
  try {
    var result = await linkPagService.processarPagamento(req.params.orderId, req.body);
    res.json(result);
  } catch (err) {
    var status = err.status || 500;
    res.status(status).json({
      autorizado: false,
      returnMessage: err.message,
      detail: err.detail,
    });
  }
});

// ============================================================
// EXTRATO BANCARIO — Importacao para Odoo
// ============================================================

// POST /api/v1/itau/extrato/importar
// Body: { data_inicial?: "YYYY-MM-DD", data_final?: "YYYY-MM-DD" }
// Se nao informar, busca ontem (D-1)
router.post('/extrato/importar', async function(req, res) {
  try {
    var ontem = new Date(Date.now() - 24 * 3600000);
    var di = req.body.data_inicial || ontem.toISOString().substring(0, 10);
    var df = req.body.data_final || di;

    console.log('[EXTRATO-IMPORT] Buscando extrato: ' + di + ' ate ' + df);
    var transacoes = await buscarExtratoNormalizado(di, df);

    if (!transacoes.length) {
      return res.json({ success: true, message: 'Extrato vazio (' + di + ' a ' + df + ')', transacoes: 0 });
    }

    // Cria o extrato no Odoo
    var resultado = await criarExtrato(df, transacoes);

    res.json({
      success: true,
      message: transacoes.length + ' transacoes importadas para o diario ' + resultado.journalName,
      transacoes: transacoes.length,
      saldo: resultado.balance,
      statement_id: resultado.statementId,
    });
  } catch (err) {
    console.error('[EXTRATO-IMPORT] ERRO:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao importar extrato: ' + err.message });
  }
});

// GET /api/v1/itau/extrato/preview
// Preview do extrato (nao cria no Odoo)
router.get('/extrato/preview', async function(req, res) {
  try {
    var di = req.query.data_inicial || new Date(Date.now() - 24 * 3600000).toISOString().substring(0, 10);
    var df = req.query.data_final || di;

    var transacoes = await buscarExtratoNormalizado(di, df);
    res.json({ success: true, data_inicial: di, data_final: df, transacoes: transacoes });
  } catch (err) {
    console.error('[EXTRATO-PREVIEW] ERRO:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao buscar extrato: ' + err.message });
  }
});

// GET /api/v1/itau/extrato/cron — Chamada diaria automatica
// Protegido por secret separado (CRON_SECRET)
router.get('/extrato/cron', async function(req, res) {
  var cronSecret = process.env.ODOO_BANK_STATEMENT_IMPORT_CRON_SECRET || '';
  if (!cronSecret || req.query.secret !== cronSecret) {
    return res.status(403).json({ success: false, message: 'Secret invalido' });
  }

  try {
    var ontem = new Date(Date.now() - 24 * 3600000);
    var di = ontem.toISOString().substring(0, 10);
    var df = di;

    console.log('[EXTRATO-CRON] Execucao automatica diaria: ' + di);
    var transacoes = await buscarExtratoNormalizado(di, df);

    if (!transacoes.length) {
      console.log('[EXTRATO-CRON] Nenhuma transacao em ' + di);
      return res.json({ success: true, message: 'Extrato vazio', transacoes: 0 });
    }

    // === AJL 14/12/2026 (v1.2.66): dedup — se o extrato do dia JA foi importado
    // (import manual ou execucao anterior do cron), NAO cria statement duplicado ===
    var journalCron = await findBankJournal();
    var existingCronStmt = await findExistingStatement(journalCron.id, di);
    if (existingCronStmt && existingCronStmt.length) {
      console.log('[EXTRATO-CRON] Extrato de ' + di + ' ja existe (id=' + existingCronStmt[0] + ') — pulando criacao');
      return res.json({ success: true, message: 'Extrato de ' + di + ' ja importado (statement ' + existingCronStmt[0] + ')', transacoes: 0, statement_id: existingCronStmt[0], ja_importado: true });
    }

    var resultado = await criarExtrato(df, transacoes);
    console.log('[EXTRATO-CRON] Extrato criado: ' + resultado.statementId + ' (' + transacoes.length + ' linhas)');

    res.json({ success: true, transacoes: transacoes.length, statement_id: resultado.statementId, saldo: resultado.balance });
  } catch (err) {
    console.error('[EXTRATO-CRON] ERRO:', err.message);
    res.status(500).json({ success: false, message: 'Erro cron extrato: ' + err.message });
  }
});

// GET /api/v1/itau/extrato/validar-cadeia — v1.2.67 (15/12/2026)
// Validacao oficial do portal ("Como testar"): token + /sandbox/ca-validation
// nos hosts novos (gateway) e legados com mTLS + x-itau-apikey, e probe
// /account-statement/v1/balances nos gateways. Aponta exatamente onde o 403
// nasce (host/cadeia/credencial) — executar DEPOIS de colar as envs no Render.
router.get('/extrato/validar-cadeia', apiKeyAuth, async function(req, res) {
  try {
    var resultado = await require('../services/itau-extrato').validarCadeia();
    res.json(resultado);
  } catch (err) {
    console.error('[EXTRATO-VALIDAR] ERRO:', err.message);
    res.status(500).json({ success: false, message: 'Erro na validacao: ' + err.message });
  }
});

module.exports = router;