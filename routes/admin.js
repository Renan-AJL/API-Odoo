/**
 * routes/admin.js — Painel Admin AJL (v4 — filtros SIEG estilo imagem)
 */
'use strict';
const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const config  = require('../config');
const xmlrpc  = require('xmlrpc');

// ── Cache ZIP em memória (chave -> xmlString, TTL 30min) ─────────
var _zipCache = {}; // { chave: { xml: string, ts: number } }
var ZIP_CACHE_TTL = 30 * 60 * 1000;
function cacheSet(chave, xml) { _zipCache[chave] = { xml, ts: Date.now() }; }
function cacheGet(chave) {
  var e = _zipCache[chave];
  if (!e) return null;
  if (Date.now() - e.ts > ZIP_CACHE_TTL) { delete _zipCache[chave]; return null; }
  return e.xml;
}
setInterval(function() {
  var now = Date.now();
  Object.keys(_zipCache).forEach(function(k) { if (now - _zipCache[k].ts > ZIP_CACHE_TTL) delete _zipCache[k]; });
}, 10 * 60 * 1000);

// ── Auth ──────────────────────────────────────────────────────────
const ADMIN_USER   = process.env.ADMIN_USER     || 'admin';
const ADMIN_PASS   = process.env.ADMIN_PASSWORD || 'ajl2025';
const TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || process.env.API_SECRET_KEY || 'ajl-admin-secret';
const COOKIE_NAME  = 'ajl_admin_token';
const COOKIE_TTL   = 8 * 60 * 60 * 1000;

function parseCookies(req) {
  var list = {};
  var header = req.headers && req.headers.cookie;
  if (!header) return list;
  header.split(';').forEach(function(c) {
    var idx = c.indexOf('=');
    if (idx < 0) return;
    var k = c.slice(0, idx).trim();
    var v = c.slice(idx + 1).trim();
    if (v[0] === '"') v = v.slice(1, -1);
    list[k] = decodeURIComponent(v);
  });
  return list;
}

function makeToken(user) {
  var exp     = Date.now() + COOKIE_TTL;
  var payload = user + ':' + exp;
  var sig     = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex');
  return payload + ':' + sig;
}

function validateToken(token) {
  if (!token) return false;
  var idx = token.lastIndexOf(':');
  if (idx < 0) return false;
  var sig     = token.slice(idx + 1);
  var payload = token.slice(0, idx);
  var parts   = payload.split(':');
  if (parts.length < 2) return false;
  var exp     = parseInt(parts[parts.length - 1]);
  if (isNaN(exp) || Date.now() > exp) return false;
  var expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex');
  return sig === expected;
}

function auth(req, res, next) {
  var cookies = parseCookies(req);
  if (validateToken(cookies[COOKIE_NAME])) return next();
  var ah = req.headers['authorization'] || '';
  if (ah.startsWith('Bearer ') && validateToken(ah.slice(7))) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ erro: 'Não autenticado' });
  res.redirect('/admin/login');
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('Timeout ' + ms + 'ms')), ms))]);
}

function odooClient(url) {
  var base = (url || '').replace(/\/+$/, '');
  var host = base.replace(/^https?:\/\//, '');
  var secure = base.startsWith('https');
  var fn = secure ? xmlrpc.createSecureClient : xmlrpc.createClient;
  return {
    common: fn({ host, path: '/xmlrpc/2/common', port: secure ? 443 : 80 }),
    models: fn({ host, path: '/xmlrpc/2/object', port: secure ? 443 : 80 }),
  };
}

function odooAuth(c, db, user, pass) {
  return withTimeout(new Promise((res, rej) => {
    c.common.methodCall('authenticate', [db, user, pass, {}], (err, uid) => {
      if (err || !uid) rej(new Error('Auth falhou: ' + (err && (err.faultString || err.message) || 'uid nulo')));
      else res(uid);
    });
  }), 15000);
}

function odooKw(c, db, uid, pass, model, method, args, kwargs) {
  var params = [db, uid, pass, model, method, args || []];
  if (kwargs) params.push(kwargs);
  return withTimeout(new Promise((res, rej) => {
    c.models.methodCall('execute_kw', params, (err, r) => {
      if (err) rej(new Error(err.faultString || err.message)); else res(r);
    });
  }), 20000);
}

// ── Login ─────────────────────────────────────────────────────────
router.get('/login', (req, res) => res.send(loginHtml(req.query.erro ? 'Usuário ou senha inválidos.' : '')));

router.use(express.json());
router.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  if (req.body.usuario === ADMIN_USER && req.body.senha === ADMIN_PASS) {
    var token = makeToken(req.body.usuario);
    var secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie',
      COOKIE_NAME + '=' + encodeURIComponent(token) +
      '; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(COOKIE_TTL / 1000) +
      (secure ? '; Secure' : ''));
    return res.redirect('/admin');
  }
  res.redirect('/admin/login?erro=1');
});

router.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=/admin; HttpOnly; Max-Age=0');
  res.redirect('/admin/login');
});

router.get('/', auth, (req, res) => res.send(dashHtml()));

// ════════════════════════════════════════════════════════════════
// APIs — SIEG
// ════════════════════════════════════════════════════════════════

router.get('/api/sieg/emitidas', auth, async (req, res) => {
  try {
    var cfg = config.odoo;
    if (!cfg.url) return res.json({ erro: 'ODOO_URL não configurada', registros: [] });
    var { dataInicio, dataFim, status: st, busca } = req.query;
    var c   = odooClient(cfg.url);
    var uid = await odooAuth(c, cfg.db, cfg.user, cfg.password);
    var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);
    var domain = [['move_type', '=', 'out_invoice'], ['x_studio_nfe_chave', '!=', false]];
    if (st && st !== 'todos') domain.push(['x_studio_nfe_status', '=', st]);
    if (dataInicio) domain.push(['invoice_date', '>=', dataInicio]);
    if (dataFim)    domain.push(['invoice_date', '<=', dataFim]);
    if (busca)      domain.push(['name', 'ilike', busca]);
    var ids = await ekw('account.move', 'search', [domain], { order: 'invoice_date desc', limit: 200 });
    var registros = [];
    if (ids.length) {
      var rows = await ekw('account.move', 'read', [ids, [
        'name', 'partner_id', 'invoice_date', 'amount_total',
        'x_studio_nfe_status', 'x_studio_nfe_chave', 'x_studio_nfe_protocolo',
      ]]);
      registros = rows.map(r => ({
        id: r.id,
        numero: r.name,
        cliente: Array.isArray(r.partner_id) ? r.partner_id[1] : String(r.partner_id || ''),
        data: r.invoice_date,
        valor: r.amount_total,
        status: r.x_studio_nfe_status,
        chave: r.x_studio_nfe_chave,
        protocolo: r.x_studio_nfe_protocolo,
      }));
    }
    res.json({ total: registros.length, registros });
  } catch(e) {
    console.error('[ADMIN] sieg/emitidas erro:', e.message);
    res.json({ erro: e.message, registros: [] });
  }
});

// NF-e recebidas — idêntico ao bcc8d068, + filtro nomeDestinatario
router.get('/api/sieg/recebidas', auth, async (req, res) => {
  try {
    var axios = require('axios');
    var { getAuthHeaders } = require('../services/sieg-auth');
    var headers = await withTimeout(getAuthHeaders(), 15000);
    var { dataInicio, dataFim, cnpjEmitente, cnpjDestinatario, pagina, tipoXml, nomeEmitente, nomeDestinatario } = req.query;

    var skip = ((parseInt(pagina) || 1) - 1) * 50;
    var body = {
      TipoXml: parseInt(tipoXml) || 1,
      Take: 50,
      Skip: skip,
    };
    if (dataInicio)       body.DataEmissaoInicio = dataInicio + 'T00:00:00Z';
    if (dataFim)          body.DataEmissaoFim    = dataFim   + 'T23:59:59Z';
    if (cnpjEmitente)     body.CNPJemit          = cnpjEmitente.replace(/\D/g, '');
    if (cnpjDestinatario) body.CNPJdest          = cnpjDestinatario.replace(/\D/g, '');

    console.log('[ADMIN] sieg/recebidas body:', JSON.stringify(body));

    var resp = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', body, {
      headers, timeout: 25000, responseType: 'arraybuffer',
    }), 30000);

    var respBuffer = resp.data;
    console.log('[ADMIN] sieg/recebidas HTTP', resp.status, 'bytes:', respBuffer && respBuffer.length);

    if (!Buffer.isBuffer(respBuffer) && !respBuffer) {
      return res.json({ erro: 'Resposta vazia da SIEG', registros: [] });
    }

    var AdmZip = require('adm-zip');
    var zip = new AdmZip(respBuffer);
    var entries = zip.getEntries();
    console.log('[ADMIN] ZIP entries:', entries.length);

    var registros = [];
    var chavesVistas = {};
    for (var entry of entries) {
      if (entry.isDirectory) continue;
      try {
        var xmlStr = zip.readAsText(entry);
        var xml = xmlStr
          .replace(/\s+xmlns(?::[^=]+)?="[^"]*"/g, '')
          .replace(/<([A-Za-z]+):[A-Za-z]/g, function(m,p){ return '<'; })
          .replace(/<\/([A-Za-z]+):[A-Za-z]/g, function(m,p){ return '</'; });

        function xt(tag) {
          var re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\/' + tag + '>', 'i');
          var m = xml.match(re);
          return m ? m[1].replace(/<[^>]+>/g, '').trim() : '';
        }
        function xb(parent, tag) {
          var rp = new RegExp('<' + parent + '(?:\\s[^>]*)?>([\\s\\S]*?)<\/' + parent + '>', 'i');
          var mp = xml.match(rp);
          if (!mp) return '';
          var re2 = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\/' + tag + '>', 'i');
          var m2 = mp[1].match(re2);
          return m2 ? m2[1].replace(/<[^>]+>/g, '').trim() : '';
        }

        var chaveM = xml.match(/Id="(?:NFe|CTe|MDFe)?(\d{44})"/i)
                  || xml.match(/<chNFe>(\d{44})</)
                  || xml.match(/<chCTe>(\d{44})</);
        var chave = chaveM ? chaveM[1] : '';

        if (chave && chavesVistas[chave]) continue;
        if (chave) chavesVistas[chave] = true;
        if (chave) cacheSet(chave, xmlStr);

        var emitNome = xb('emit','xFant') || xb('emit','xNome') || '';
        var emitCNPJ = xb('emit','CNPJ')  || xb('emit','CPF')   || '';
        var destNome = xb('dest','xNome') || '';
        var destCNPJ = xb('dest','CNPJ')  || xb('dest','CPF')   || '';
        var dhEmi    = xt('dhEmi') || xt('dEmi') || '';
        var vNF      = parseFloat(xt('vNF') || xt('vCT') || xt('vTPrest') || '0') || 0;
        var nNF      = xt('nNF') || xt('nCT') || xt('nMDF') || '';
        var serie    = xt('serie') || '';

        registros.push({
          chave, numero: nNF, serie,
          emitente: emitNome, cnpjEmitente: emitCNPJ,
          destinatario: destNome, cnpjDestinatario: destCNPJ,
          dataEmissao: dhEmi.slice(0, 10), valor: vNF,
        });
        if (registros.length <= 2) {
          console.log('[ADMIN] XML parse sample — emit:', emitNome, 'dest:', destNome, 'nNF:', nNF, 'vNF:', vNF, 'chave:', chave.slice(0,10));
        }
      } catch(ezip) {
        console.warn('[ADMIN] Erro ao parsear entry', entry.entryName, ezip.message);
      }
    }

    if (nomeEmitente) {
      var ne = nomeEmitente.toUpperCase();
      registros = registros.filter(function(r) { return (r.emitente || '').toUpperCase().indexOf(ne) !== -1; });
    }
    if (nomeDestinatario) {
      var nd = nomeDestinatario.toUpperCase();
      registros = registros.filter(function(r) { return (r.destinatario || '').toUpperCase().indexOf(nd) !== -1; });
    }
    res.json({ total: registros.length, registros, pagina: parseInt(pagina) || 1 });
  } catch(e) {
    console.error('[ADMIN] sieg/recebidas erro:', e.message);
    res.json({ erro: 'SIEG: ' + e.message, registros: [] });
  }
});

// Download XML individual
router.get('/api/sieg/xml/:chave', auth, async (req, res) => {
  try {
    var chave = req.params.chave;
    var cached = cacheGet(chave);
    if (cached) {
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="NFe_' + chave + '.xml"');
      return res.send(cached);
    }
    var axios  = require('axios');
    var AdmZip = require('adm-zip');
    var { getAuthHeaders } = require('../services/sieg-auth');
    var headers = await withTimeout(getAuthHeaders(), 15000);
    var tipoXml = parseInt(req.query.tipoXml) || 1;
    var aamm = chave.slice(2, 6);
    var ano  = '20' + aamm.slice(0, 2);
    var mes  = aamm.slice(2, 4);
    var di   = ano + '-' + mes + '-01';
    var dfDate = new Date(parseInt(ano), parseInt(mes), 0);
    var df   = ano + '-' + mes + '-' + String(dfDate.getDate()).padStart(2,'0');
    console.log('[ADMIN] xml/chave fallback SIEG — chave:', chave.slice(0,10)+'...', 'período:', di, '-', df);
    // AJL 05/11 (v1.2.20) — SIEG limitou Take <= 50: paginacao Skip (max 600 docs)
    var found   = null;
    for (var pgX = 0; pgX < 12 && !found; pgX++) {
      var body = { TipoXml: tipoXml, Take: 50, Skip: pgX * 50,
        DataEmissaoInicio: di + 'T00:00:00Z', DataEmissaoFim: df + 'T23:59:59Z',
      };
      var resp;
      try {
        resp = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', body, {
          headers, timeout: 30000, responseType: 'arraybuffer', validateStatus: function (s) { return s < 500; },
        }), 35000);
      } catch (ePgX) { break; }
      if (resp.status === 404) break;
      if (resp.status !== 200) break;
      var zip     = new AdmZip(resp.data);
      var entries = zip.getEntries();
      if (!entries.length) break;
      for (var entry of entries) {
        if (entry.isDirectory) continue;
        var xmlStr = zip.readAsText(entry);
        var km = xmlStr.match(/Id="(?:NFe|CTe|MDFe)?(\d{44})"/i);
        if (km) cacheSet(km[1], xmlStr);
        if (xmlStr.indexOf(chave) !== -1) found = xmlStr;
      }
    }
    if (!found) return res.status(404).json({ erro: 'XML não encontrado no cofre SIEG para esta chave' });
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="NFe_' + chave + '.xml"');
    res.send(found);
  } catch(e) {
    console.error('[ADMIN] xml/chave erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

// Download PDF — gera DANFE local via danfe-pdf.js (GetPdf SIEG retorna 404)
router.get('/api/sieg/pdf/:chave', auth, async (req, res) => {
  try {
    var chave   = req.params.chave;
    var tipoXml = parseInt(req.query.tipoXml) || 1;

    // 1. Tentar cache XML (populado na listagem)
    var xmlStr = cacheGet(chave);

    // 2. Fallback: buscar mês da chave no cofre SIEG
    if (!xmlStr) {
      var axios  = require('axios');
      var AdmZip = require('adm-zip');
      var { getAuthHeaders } = require('../services/sieg-auth');
      var headers = await withTimeout(getAuthHeaders(), 15000);
      var aamm = chave.slice(2, 6);
      var ano  = '20' + aamm.slice(0, 2);
      var mes  = aamm.slice(2, 4);
      var di   = ano + '-' + mes + '-01';
      var dfD  = new Date(parseInt(ano), parseInt(mes), 0);
      var df   = ano + '-' + mes + '-' + String(dfD.getDate()).padStart(2,'0');
      console.log('[ADMIN] pdf fallback SIEG — chave:', chave.slice(0,10)+'...', 'período:', di, '-', df);
      // AJL 05/11 (v1.2.20) — Take <= 50 + paginacao Skip (max 600 docs)
      for (var pgY = 0; pgY < 12 && !xmlStr; pgY++) {
        var zResp;
        try {
          zResp = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', {
            TipoXml: tipoXml, Take: 50, Skip: pgY * 50,
            DataEmissaoInicio: di + 'T00:00:00Z', DataEmissaoFim: df + 'T23:59:59Z',
          }, { headers, timeout: 30000, responseType: 'arraybuffer', validateStatus: function (s) { return s < 500; } }), 35000);
        } catch (ePgY) { break; }
        if (zResp.status === 404) break;
        if (zResp.status !== 200) break;
        var zip = new AdmZip(zResp.data);
        var zEntries = zip.getEntries();
        if (!zEntries.length) break;
        for (var entry of zEntries) {
          if (entry.isDirectory) continue;
          var xs = zip.readAsText(entry);
          var km = xs.match(/Id="(?:NFe|CTe|MDFe)?(\d{44})"/i);
          if (km) cacheSet(km[1], xs);
          if (xs.indexOf(chave) !== -1) xmlStr = xs;
        }
      }
    }

    if (!xmlStr) {
      return res.status(404).json({
        erro: 'XML não encontrado no cofre SIEG — não é possível gerar o DANFE.',
        dica: 'Recarregue a listagem antes de baixar o PDF (popula o cache do XML).',
        chave,
      });
    }

    // 3. Gerar DANFE localmente (pdfkit + bwip-js)
    var { gerarDanfePdf } = require('../services/danfe-pdf');
    var pdfBuf = await gerarDanfePdf(xmlStr);
    console.log('[ADMIN] pdf DANFE local OK —', pdfBuf.length, 'bytes, chave:', chave.slice(0,10)+'...');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="NFe_' + chave + '.pdf"');
    res.send(pdfBuf);
  } catch(e) {
    console.error('[ADMIN] pdf/chave erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

// Download ZIP direto da SIEG

// POST /api/sieg/pdf-zip — gera ZIP com PDFs DANFE das chaves enviadas
// (recebidas: {chaves:[], tipoXml} | emitidas: {ids:[]} — usa anexo DANFE da fatura)
router.post('/api/sieg/pdf-zip', auth, async (req, res) => {
  try {
    var chaves = (req.body && req.body.chaves) || [];
    var tipoXml = parseInt((req.body && req.body.tipoXml) || 1) || 1;
    var ids = ((req.body && req.body.ids) || []).map(function(x) { return parseInt(x); }).filter(Boolean);
    if (!chaves.length && !ids.length) return res.status(400).json({ erro: 'Nenhuma chave/fatura informada' });
    if ((chaves.length + ids.length) > 100) return res.status(400).json({ erro: 'Máximo 100 NF-e por vez' });

    var AdmZip = require('adm-zip');
    var zip = new AdmZip();
    var erros = [];
    var total = 0;

    // ── Emitidas (por id da fatura): anexo DANFE_*.pdf → XML → gerar ──
    if (ids.length) {
      var cfg = config.odoo;
      if (!cfg.url) return res.status(500).json({ erro: 'ODOO_URL não configurada' });
      var c   = odooClient(cfg.url);
      var uid = await odooAuth(c, cfg.db, cfg.user, cfg.password);
      var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);
      var moves = await lerMoves(ekw, ids);
      var coletado = await coletarXmlsEmitidas(ekw, moves);
      var { gerarDanfePdf } = require('../services/danfe-pdf');
      for (var mv of moves) {
        try {
          var chaveMv = mv.chave || ('fatura_' + mv.id);
          // 1. anexo PDF
          var atts = await ekw('ir.attachment', 'search_read', [[
            ['res_model', '=', 'account.move'], ['res_id', '=', mv.id], ['mimetype', '=', 'application/pdf'],
          ]], { fields: ['name'] });
          atts.sort(function(a, b) { return b.id - a.id; });
          var pdfEnviado = false;
          if (atts.length) {
            var raws = await ekw('ir.attachment', 'read', [[atts[0].id], ['raw']]);
            if (raws.length && raws[0].raw) {
              zip.addFile('NFe_' + chaveMv + '.pdf', Buffer.from(raws[0].raw, 'base64'));
              total++; pdfEnviado = true;
            }
          }
          // 2. gera do XML (anexo Odoo → SIEG)
          if (!pdfEnviado) {
            var xmlMv = (coletado[mv.id] && coletado[mv.id].xml) || null;
            if (!xmlMv && mv.chave) {
              var cacheXml = cacheGet(mv.chave);
              if (cacheXml) xmlMv = cacheXml;
              else xmlMv = await siegXmlPorChave(mv.chave, 2);
            }
            if (!xmlMv) { erros.push((mv.name || chaveMv) + ' (nem PDF nem XML)'); continue; }
            var pdfBuf = await gerarDanfePdf(xmlMv);
            zip.addFile('NFe_' + chaveMv + '.pdf', pdfBuf);
            total++;
          }
        } catch(eMv) {
          erros.push((mv.name || mv.id) + ' (' + eMv.message + ')');
        }
      }
    }

    // ── Recebidas (por chave): cache → SIEG → gerar DANFE ──
    for (var chave of chaves) {
      try {
        // 1. tenta cache
        var xmlStr = cacheGet(chave);
        // 2. sem cache → busca SIEG
        if (!xmlStr) {
          var axios  = require('axios');
          var { getAuthHeaders } = require('../services/sieg-auth');
          var headers = await withTimeout(getAuthHeaders(), 15000);
          var aamm = chave.slice(2, 6);
          var ano  = '20' + aamm.slice(0, 2);
          var mes  = aamm.slice(2, 4);
          var di   = ano + '-' + mes + '-01';
          var dfD  = new Date(parseInt(ano), parseInt(mes), 0);
          var df   = ano + '-' + mes + '-' + String(dfD.getDate()).padStart(2,'0');
          var zResp = null;
          // AJL 05/11 (v1.2.20) — Take <= 50 + paginacao Skip (max 600 docs)
          for (var pgZ = 0; pgZ < 12 && !xmlStr; pgZ++) {
            try {
              zResp = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', {
                TipoXml: tipoXml, Take: 50, Skip: pgZ * 50,
                DataEmissaoInicio: di + 'T00:00:00Z', DataEmissaoFim: df + 'T23:59:59Z',
              }, { headers, timeout: 30000, responseType: 'arraybuffer', validateStatus: function (s) { return s < 500; } }), 35000);
            } catch (ePgZ) { break; }
            if (!zResp || zResp.status === 404) break;
            if (zResp.status !== 200) break;
            var tmpZip = new AdmZip(zResp.data);
            var tEntries = tmpZip.getEntries();
            if (!tEntries.length) break;
            for (var entry of tEntries) {
              if (entry.isDirectory) continue;
              var xs = tmpZip.readAsText(entry);
              var km = xs.match(/Id="(?:NFe|CTe|MDFe)?(\d{44})"/i);
              if (km) cacheSet(km[1], xs);
              if (xs.indexOf(chave) !== -1) xmlStr = xs;
            }
          }
        }
        if (!xmlStr) { erros.push(chave.slice(0,10)+'... (XML não encontrado)'); continue; }
        var pdfBuf = await gerarDanfePdf(xmlStr);
        zip.addFile('NFe_' + chave + '.pdf', pdfBuf);
      } catch(eChave) {
        erros.push(chave.slice(0,10)+'... (' + eChave.message + ')');
      }
    }

    if (zip.getEntries().length === 0) {
      return res.status(404).json({ erro: 'Nenhum PDF gerado. ' + erros.join('; ') });
    }

    var zipBuf = zip.toBuffer();
    var nome = 'danfe-' + new Date().toISOString().slice(0,10) + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nome + '"');
    res.send(zipBuf);
  } catch(e) {
    console.error('[ADMIN] pdf-zip erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

router.get('/api/sieg/download-zip', auth, async (req, res) => {
  try {
    var axios = require('axios');
    var { getAuthHeaders } = require('../services/sieg-auth');
    var headers = await withTimeout(getAuthHeaders(), 15000);
    var { dataInicio, dataFim, tipoXml } = req.query;
    var hoje = new Date();
    var tresAtras = new Date(hoje); tresAtras.setDate(hoje.getDate() - 3);
    var di = dataInicio || tresAtras.toISOString().slice(0,10);
    var df = dataFim    || hoje.toISOString().slice(0,10);
    var body = {
      TipoXml: parseInt(tipoXml) || 1,
      Take: 50, Skip: 0,
      DataEmissaoInicio: di + 'T00:00:00Z',
      DataEmissaoFim:    df + 'T23:59:59Z',
    };
    // AJL 05/11 (v1.2.20) — Take <= 50: agrega ate 12 paginas no zip de saida
    var resp = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', body, {
      headers, timeout: 30000, responseType: 'arraybuffer',
    }), 35000);
    var saida = new AdmZip(resp.data);
    for (var pgW = 1; pgW < 12; pgW++) {
      var rW;
      try {
        rW = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', Object.assign({}, body, { Skip: pgW * 50 }), {
          headers, timeout: 30000, responseType: 'arraybuffer', validateStatus: function (s) { return s < 500; },
        }), 35000);
      } catch (eW) { break; }
      if (rW.status !== 200) break;
      var zW = new AdmZip(rW.data);
      var eW2 = zW.getEntries();
      if (!eW2.length) break;
      for (var eW3 of eW2) {
        if (eW3.isDirectory) continue;
        try { saida.addFile(eW3.entryName, zW.readFile(eW3)); } catch (eW4) {}
      }
      if (eW2.length < 50) break;
    }
    var tipoLabel = { 1:'recebidas', 2:'emitidas-cofre', 3:'cte', 4:'nfse', 6:'nfce' };
    var nome = 'sieg-nfe-' + (tipoLabel[parseInt(tipoXml)||1] || 'docs') + '-' + di + '-a-' + df + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nome + '"');
    res.send(saida.toBuffer());
  } catch(e) {
    res.status(500).json({ erro: e.message });
  }
});

// ════════════════════════════════════════════════════════════════
// NF-e EMITIDAS — download de XML/PDF
// Fonte primária: anexo do XML na própria fatura (ir.attachment, gravado
// pelo emissor SIEG). Fallback: cofre SIEG (baixar-xmls TipoXml=2, mês da chave).
// ════════════════════════════════════════════════════════════════

// Baixa todos os XMLs de um período no cofre SIEG (paginado) → Map chave → xmlStr
async function siegBaixarPeriodo(tipoXml, di, df) {
  var axios = require('axios');
  var AdmZip = require('adm-zip');
  var { getAuthHeaders } = require('../services/sieg-auth');
  var headers = await withTimeout(getAuthHeaders(), 15000);
  var mapa = new Map();
  var take = 50, skip = 0;
  for (var rodada = 0; rodada < 20; rodada++) {
    var resp = await withTimeout(axios.post('https://api.sieg.com/api/v1/baixar-xmls', {
      TipoXml: tipoXml, Take: take, Skip: skip,
      DataEmissaoInicio: di + 'T00:00:00Z', DataEmissaoFim: df + 'T23:59:59Z',
    }, { headers, timeout: 40000, responseType: 'arraybuffer' }), 45000);
    var zip = new AdmZip(resp.data);
    var entries = zip.getEntries();
    if (!entries.length) break;
    for (var entry of entries) {
      if (entry.isDirectory) continue;
      try {
        var xmlStr = zip.readAsText(entry);
        var km = xmlStr.match(/Id="(?:NFe|CTe|MDFe)?(\d{44})"/i) || xmlStr.match(/<chNFe>(\d{44})</);
        if (km) { if (!mapa.has(km[1])) mapa.set(km[1], xmlStr); cacheSet(km[1], xmlStr); }
      } catch (ez) { /* entry corrompida: pula */ }
    }
    if (entries.length < take) break;
    skip += take;
  }
  return mapa;
}

// Busca o XML de UMA chave no cofre SIEG (período = mês da chave)
async function siegXmlPorChave(chave, tipoXml) {
  var aamm = chave.slice(2, 6);
  var ano = '20' + aamm.slice(0, 2);
  var mes = aamm.slice(2, 4);
  var di = ano + '-' + mes + '-01';
  var dfD = new Date(parseInt(ano), parseInt(mes), 0);
  var df = ano + '-' + mes + '-' + String(dfD.getDate()).padStart(2, '0');
  var mapa = await siegBaixarPeriodo(tipoXml || 2, di, df);
  return mapa.get(chave) || null;
}

// Coleta os XMLs das faturas emitidas a partir dos anexos (ir.attachment).
// Para cada fatura usa o anexo NF-e_*.xml mais recente cujo conteúdo contém a chave.
async function coletarXmlsEmitidas(ekw, moves) {
  var out = {};
  var comChave = moves.filter(function(m) { return m.chave; });
  if (!comChave.length) return out;
  var ids = comChave.map(function(m) { return m.id; });

  var atts = [];
  for (var i = 0; i < ids.length; i += 200) {
    var slice = ids.slice(i, i + 200);
    var part = await ekw('ir.attachment', 'search_read', [[
      ['res_model', '=', 'account.move'], ['res_id', 'in', slice],
      ['mimetype', 'in', ['application/xml', 'text/xml']],
    ]], { fields: ['res_id', 'name', 'file_size'] });
    atts = atts.concat(part);
  }

  var byMove = {};
  atts.forEach(function(a) { (byMove[a.res_id] = byMove[a.res_id] || []).push(a); });
  Object.keys(byMove).forEach(function(k) {
    byMove[k].sort(function(a, b) {
      var ap = (a.name || '').indexOf('NF-e_') === 0 ? 1 : 0;
      var bp = (b.name || '').indexOf('NF-e_') === 0 ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.id - a.id; // mais recente primeiro
    });
  });

  var byId = {};
  comChave.forEach(function(m) { byId[m.id] = m; });
  var pendentes = {};
  comChave.forEach(function(m) {
    if (byMove[m.id] && byMove[m.id].length) pendentes[m.id] = byMove[m.id].slice();
  });

  for (var rodada = 0; rodada < 6; rodada++) {
    var restantes = Object.keys(pendentes).filter(function(mid) { return !out[mid] && pendentes[mid].length; });
    if (!restantes.length) break;
    var batch = []; var batchMap = {};
    restantes.forEach(function(mid) {
      var cand = pendentes[mid][0];
      batch.push(cand.id); batchMap[cand.id] = mid;
    });
    for (var b = 0; b < batch.length; b += 40) {
      var raws = await ekw('ir.attachment', 'read', [batch.slice(b, b + 40), ['raw']]);
      raws.forEach(function(r) {
        var mid = batchMap[r.id]; if (!mid) return;
        var move = byId[mid];
        var xml = null;
        try { xml = Buffer.from(r.raw, 'base64').toString('utf-8'); } catch (e) {}
        if (xml && move.chave && xml.indexOf(move.chave) !== -1 && !out[mid]) {
          out[mid] = { xml: xml, fonte: 'anexo-odoo' };
        }
        pendentes[mid].shift();
      });
    }
    restantes.forEach(function(mid) { if (pendentes[mid] && !pendentes[mid].length) delete pendentes[mid]; });
  }
  return out;
}

// Gera o ZIP com os XMLs das faturas (anexo Odoo → fallback SIEG por mês da chave)
async function gerarZipXmlsEmitidas(ekw, moves) {
  var coletado = await coletarXmlsEmitidas(ekw, moves);

  var faltando = moves.filter(function(m) { return m.chave && !coletado[m.id]; });
  var mapaSieg = new Map();
  if (faltando.length) {
    var meses = {};
    faltando.forEach(function(m) {
      var aamm = m.chave.slice(2, 6);
      if (!meses[aamm]) meses[aamm] = { ano: '20' + aamm.slice(0, 2), mes: aamm.slice(2, 4) };
    });
    for (var aamm in meses) {
      var mm = meses[aamm];
      var di = mm.ano + '-' + mm.mes + '-01';
      var dfD = new Date(parseInt(mm.ano), parseInt(mm.mes), 0);
      var df = mm.ano + '-' + mm.mes + '-' + String(dfD.getDate()).padStart(2, '0');
      try {
        var mapa = await siegBaixarPeriodo(2, di, df);
        mapa.forEach(function(v, k) { mapaSieg.set(k, v); });
      } catch (eS) { console.error('[ADMIN] emitidas-zip SIEG mês ' + aamm + ': ' + eS.message); }
    }
  }

  var AdmZip = require('adm-zip');
  var zip = new AdmZip();
  var usados = {};
  var achados = 0; var naoAchados = [];
  var man = ['fatura;chave;status;data;valor;fonte;arquivo'];
  moves.forEach(function(m) {
    if (!m.chave) { naoAchados.push((m.name || ('id ' + m.id)) + ' (sem chave NFe)'); return; }
    var fonte = coletado[m.id] ? 'Odoo (anexo)' : (mapaSieg.get(m.chave) ? 'SIEG' : '');
    var xml = (coletado[m.id] && coletado[m.id].xml) || mapaSieg.get(m.chave) || null;
    if (!xml) { naoAchados.push(m.name + ' — ' + m.chave.slice(0, 10) + '...'); return; }
    var nome = 'NFe_' + m.chave + '.xml';
    if (usados[nome]) { usados[nome]++; nome = 'NFe_' + m.chave + '_' + usados[nome] + '.xml'; }
    else usados[nome] = 1;
    zip.addFile(nome, Buffer.from(xml, 'utf-8'));
    achados++;
    man.push([m.name || '', m.chave, m.status || '', m.data || '', (m.valor != null ? m.valor : ''), fonte, nome].join(';'));
  });
  if (!achados) return null;
  zip.addFile('manifesto.csv', Buffer.from('\uFEFF' + man.join('\r\n'), 'utf-8'));
  if (naoAchados.length) zip.addFile('nao-encontrados.txt', Buffer.from('\uFEFF' + naoAchados.join('\r\n'), 'utf-8'));
  return { zip: zip, achados: achados, faltando: naoAchados.length };
}

// Move -> {id,name,data,valor,status,chave}
async function lerMoves(ekw, ids) {
  var rows = await ekw('account.move', 'read', [ids, [
    'name', 'invoice_date', 'amount_total', 'x_studio_nfe_status', 'x_studio_nfe_chave',
  ]]);
  return rows.map(function(r) {
    return { id: r.id, name: r.name, data: r.invoice_date, valor: r.amount_total,
      status: r.x_studio_nfe_status, chave: r.x_studio_nfe_chave || '' };
  });
}

// ── XML individual de fatura emitida (por id da fatura no Odoo) ──
router.get('/api/sieg/xml-emitida/:id', auth, async (req, res) => {
  try {
    var cfg = config.odoo;
    if (!cfg.url) return res.status(500).json({ erro: 'ODOO_URL não configurada' });
    var moveId = parseInt(req.params.id);
    if (!moveId) return res.status(400).json({ erro: 'id inválido' });
    var c   = odooClient(cfg.url);
    var uid = await odooAuth(c, cfg.db, cfg.user, cfg.password);
    var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);
    var rows = await ekw('account.move', 'read', [[moveId], ['name', 'x_studio_nfe_chave']]);
    if (!rows.length) return res.status(404).json({ erro: 'Fatura não encontrada no Odoo' });
    var move = { id: moveId, name: rows[0].name, chave: rows[0].x_studio_nfe_chave || '' };
    var xml = null, fonte = '';
    if (move.chave) {
      var coletado = await coletarXmlsEmitidas(ekw, [move]);
      if (coletado[moveId]) { xml = coletado[moveId].xml; fonte = 'anexo-odoo'; }
    }
    if (!xml && move.chave) {
      xml = await siegXmlPorChave(move.chave, 2);
      fonte = 'sieg';
    }
    if (!xml) return res.status(404).json({ erro: 'XML não encontrado (nem anexo na fatura, nem cofre SIEG)', chave: move.chave });
    console.log('[ADMIN] xml-emitida OK — fatura:', move.name, 'fonte:', fonte, 'bytes:', xml.length);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="NFe_' + (move.chave || move.name) + '.xml"');
    res.send(xml);
  } catch (e) {
    console.error('[ADMIN] xml-emitida erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

// ── PDF (DANFE) individual de fatura emitida — anexo DANFE_*.pdf ou gera do XML ──
router.get('/api/sieg/pdf-emitida/:id', auth, async (req, res) => {
  try {
    var cfg = config.odoo;
    if (!cfg.url) return res.status(500).json({ erro: 'ODOO_URL não configurada' });
    var moveId = parseInt(req.params.id);
    if (!moveId) return res.status(400).json({ erro: 'id inválido' });
    var c   = odooClient(cfg.url);
    var uid = await odooAuth(c, cfg.db, cfg.user, cfg.password);
    var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);
    var rows = await ekw('account.move', 'read', [[moveId], ['name', 'x_studio_nfe_chave']]);
    if (!rows.length) return res.status(404).json({ erro: 'Fatura não encontrada no Odoo' });
    var move = { id: moveId, name: rows[0].name, chave: rows[0].x_studio_nfe_chave || '' };

    // 1. Anexo PDF (DANFE_*.pdf mais recente)
    var atts = await ekw('ir.attachment', 'search_read', [[
      ['res_model', '=', 'account.move'], ['res_id', '=', moveId], ['mimetype', '=', 'application/pdf'],
    ]], { fields: ['name'] });
    atts.sort(function(a, b) {
      var ap = (a.name || '').indexOf('DANFE_') === 0 ? 1 : 0;
      var bp = (b.name || '').indexOf('DANFE_') === 0 ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.id - a.id;
    });
    if (atts.length) {
      var raws = await ekw('ir.attachment', 'read', [[atts[0].id], ['raw']]);
      if (raws.length && raws[0].raw) {
        var pdfBuf = Buffer.from(raws[0].raw, 'base64');
        console.log('[ADMIN] pdf-emitida OK (anexo) — fatura:', move.name, 'bytes:', pdfBuf.length);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="NFe_' + (move.chave || move.name) + '.pdf"');
        return res.send(pdfBuf);
      }
    }

    // 2. Gera DANFE a partir do XML (anexo Odoo → cofre SIEG)
    var xml = null;
    if (move.chave) {
      var coletado = await coletarXmlsEmitidas(ekw, [move]);
      if (coletado[moveId]) xml = coletado[moveId].xml;
      if (!xml) xml = await siegXmlPorChave(move.chave, 2);
    }
    if (!xml) return res.status(404).json({ erro: 'Nem PDF anexo nem XML para gerar o DANFE.', chave: move.chave });
    var { gerarDanfePdf } = require('../services/danfe-pdf');
    var pdfGerado = await gerarDanfePdf(xml);
    console.log('[ADMIN] pdf-emitida OK (gerado) — fatura:', move.name, 'bytes:', pdfGerado.length);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="NFe_' + (move.chave || move.name) + '.pdf"');
    res.send(pdfGerado);
  } catch (e) {
    console.error('[ADMIN] pdf-emitida erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

// ── ZIP com os XMLs das faturas SELECIONADAS na aba Emitidas ──
router.post('/api/sieg/emitidas-xml-zip', auth, async (req, res) => {
  try {
    var cfg = config.odoo;
    if (!cfg.url) return res.status(500).json({ erro: 'ODOO_URL não configurada' });
    var ids = ((req.body && req.body.ids) || []).map(function(x) { return parseInt(x); }).filter(Boolean);
    if (!ids.length) return res.status(400).json({ erro: 'Nenhuma fatura informada' });
    if (ids.length > 600) return res.status(400).json({ erro: 'Máximo 600 NF-e por vez' });
    var c   = odooClient(cfg.url);
    var uid = await odooAuth(c, cfg.db, cfg.user, cfg.password);
    var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);
    var moves = await lerMoves(ekw, ids);
    if (!moves.length) return res.status(404).json({ erro: 'Faturas não encontradas no Odoo' });
    var resultado = await gerarZipXmlsEmitidas(ekw, moves);
    if (!resultado) return res.status(404).json({ erro: 'Nenhum XML encontrado para as faturas selecionadas' });
    var nome = 'nfe-emitidas-selecionadas-' + new Date().toISOString().slice(0, 10) + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nome + '"');
    res.send(resultado.zip.toBuffer());
    console.log('[ADMIN] emitidas-xml-zip OK — ' + resultado.achados + ' XML(s), faltando ' + resultado.faltando);
  } catch (e) {
    console.error('[ADMIN] emitidas-xml-zip erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

// ── ZIP com os XMLs de TODO o período filtrado na aba Emitidas ──
router.get('/api/sieg/emitidas-zip', auth, async (req, res) => {
  try {
    var cfg = config.odoo;
    if (!cfg.url) return res.status(500).json({ erro: 'ODOO_URL não configurada' });
    var { dataInicio, dataFim, status: st, busca } = req.query;
    var c   = odooClient(cfg.url);
    var uid = await odooAuth(c, cfg.db, cfg.user, cfg.password);
    var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);
    var domain = [['move_type', '=', 'out_invoice'], ['x_studio_nfe_chave', '!=', false]];
    if (st && st !== 'todos') domain.push(['x_studio_nfe_status', '=', st]);
    if (dataInicio) domain.push(['invoice_date', '>=', dataInicio]);
    if (dataFim)    domain.push(['invoice_date', '<=', dataFim]);
    if (busca)      domain.push(['name', 'ilike', busca]);
    var ids = await ekw('account.move', 'search', [domain], { order: 'invoice_date desc', limit: 1000 });
    if (!ids.length) return res.status(404).json({ erro: 'Nenhuma NF-e encontrada no período' });
    var moves = await lerMoves(ekw, ids);
    var resultado = await gerarZipXmlsEmitidas(ekw, moves);
    if (!resultado) return res.status(404).json({ erro: 'Nenhum XML encontrado para o período' });
    var nome = 'nfe-emitidas-' + (dataInicio || 'inicio') + '-a-' + (dataFim || new Date().toISOString().slice(0, 10)) + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nome + '"');
    res.send(resultado.zip.toBuffer());
    console.log('[ADMIN] emitidas-zip OK — período ' + (dataInicio || '?') + ' a ' + (dataFim || '?') +
      ': ' + resultado.achados + ' XML(s), faltando ' + resultado.faltando);
  } catch (e) {
    console.error('[ADMIN] emitidas-zip erro:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

router.get('/api/status', auth, (req, res) => {
  var sieg = { tpAmb: process.env.SIEG_TP_AMB === '1' ? 'Produção' : 'Homologação' };
  res.json({
    ok: true,
    uptime_s: Math.floor(process.uptime()),
    ambiente: sieg.tpAmb,
    timestamp: new Date().toISOString(),
  });
});

// ════════════════════════════════════════════════════════════════
// HTML
// ════════════════════════════════════════════════════════════════
function loginHtml(erro) {
  return `<!DOCTYPE html><html lang="pt-BR"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AJL Admin — Login</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:linear-gradient(135deg,#1a1a2e,#0f3460);min-height:100vh;display:flex;align-items:center;justify-content:center}
.card{background:#fff;border-radius:16px;box-shadow:0 20px 60px rgba(0,0,0,.4);padding:48px 40px;width:100%;max-width:400px}
h1{font-size:26px;font-weight:700;color:#1a1a2e;text-align:center;margin-bottom:6px}
h1 span{color:#e84545}
.sub{text-align:center;color:#666;font-size:13px;margin-bottom:32px}
label{display:block;font-size:12px;font-weight:600;color:#444;margin-bottom:6px;text-transform:uppercase}
input{width:100%;padding:12px 14px;border:2px solid #e5e5e5;border-radius:8px;font-size:15px;outline:none;transition:border .2s;margin-bottom:18px}
input:focus{border-color:#0f3460}
button{width:100%;padding:14px;background:#0f3460;color:#fff;border:none;border-radius:8px;font-size:16px;font-weight:600;cursor:pointer}
button:hover{background:#1a4a8a}
.erro{background:#fff0f0;color:#c00;border:1px solid #fcc;border-radius:8px;padding:12px;font-size:13px;margin-bottom:18px;text-align:center}
</style></head><body>
<div class="card">
  <h1>AJL <span>Admin</span></h1>
  <div class="sub">Painel de Controle</div>
  ${erro ? `<div class="erro">⚠️ ${erro}</div>` : ''}
  <form method="POST" action="/admin/login">
    <label>Usuário</label><input name="usuario" type="text" required autocomplete="username">
    <label>Senha</label><input name="senha" type="password" required autocomplete="current-password">
    <button type="submit">Entrar</button>
  </form>
</div></body></html>`;
}

function dashHtml() {
  return `<!DOCTYPE html><html lang="pt-BR"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AJL Admin</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#0d1117;--bg2:#161b22;--bg3:#21262d;--bd:#30363d;--tx:#c9d1d9;--tx2:#8b949e;--ac:#58a6ff;--gr:#3fb950;--rd:#f85149;--yw:#d29922;--pu:#bc8cff}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:var(--bg);color:var(--tx);min-height:100vh}
.topbar{background:var(--bg2);border-bottom:1px solid var(--bd);padding:0 24px;display:flex;align-items:center;height:56px;position:sticky;top:0;z-index:100;gap:16px}
.topbar h1{font-size:18px;font-weight:700;color:#fff}.topbar h1 span{color:#f85149}
.tag{font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600}
.tag-prod{background:#1f3a1f;color:#3fb950;border:1px solid #238636}
.tag-hom{background:#3a2e1f;color:#d29922;border:1px solid #bb8009}
.ml{margin-left:auto}.topbar a{color:var(--tx2);font-size:13px;text-decoration:none}
.topbar a:hover{color:var(--tx)}
.tabs{background:var(--bg2);border-bottom:1px solid var(--bd);padding:0 20px;display:flex;overflow-x:auto}
.tab{padding:14px 18px;font-size:13px;font-weight:500;color:var(--tx2);cursor:pointer;border-bottom:2px solid transparent;white-space:nowrap;user-select:none}
.tab:hover{color:var(--tx)}.tab.on{color:var(--ac);border-bottom-color:var(--ac)}
.subtabs{display:flex;gap:0;margin-bottom:20px;background:var(--bg3);border-radius:8px;padding:4px;width:fit-content}
.stab{padding:7px 18px;border-radius:6px;font-size:13px;font-weight:500;color:var(--tx2);cursor:pointer;transition:all .15s;user-select:none}
.stab:hover{color:var(--tx)}.stab.on{background:var(--bg2);color:var(--ac);box-shadow:0 1px 4px rgba(0,0,0,.3)}
.main{padding:24px;max-width:1400px;margin:0 auto}
.pane{display:none}.pane.on{display:block}
.panel{background:var(--bg2);border:1px solid var(--bd);border-radius:12px;overflow:hidden;margin-bottom:20px}
.ph{padding:16px 20px;border-bottom:1px solid var(--bd);display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ph h3{font-size:14px;font-weight:600;color:#fff;flex:1}
.pb{padding:20px}
.filters{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.fg{display:flex;flex-direction:column;gap:4px}
.fg label{font-size:11px;color:var(--tx2);text-transform:uppercase;letter-spacing:.4px}
.fg input,.fg select{background:var(--bg3);border:1px solid var(--bd);color:var(--tx);padding:7px 12px;border-radius:6px;font-size:13px;outline:none;min-width:110px}
.fg input:focus,.fg select:focus{border-color:var(--ac)}
.btn{padding:7px 14px;border-radius:6px;border:none;cursor:pointer;font-size:13px;font-weight:500}
.btn-p{background:var(--ac);color:#fff}.btn-p:hover{background:#79b8ff}
.btn-o{background:transparent;color:var(--tx2);border:1px solid var(--bd)}.btn-o:hover{border-color:var(--tx);color:var(--tx)}
.btn-xl{background:#1e3a1e;color:#3fb950;border:1px solid #238636;padding:7px 14px;border-radius:6px;font-size:13px;font-weight:500;cursor:pointer}.btn-xl:hover{background:#1a5c1a}
.bgroup{display:flex;gap:6px;flex-wrap:wrap}
.tw{overflow-x:auto;margin-top:16px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--tx2);border-bottom:1px solid var(--bd);white-space:nowrap}
td{padding:11px 12px;border-bottom:1px solid var(--bd);color:var(--tx);vertical-align:middle}
tr:last-child td{border-bottom:none}tr:hover td{background:rgba(255,255,255,.02)}
.b{display:inline-flex;align-items:center;font-size:11px;font-weight:600;padding:3px 8px;border-radius:20px;text-transform:uppercase;letter-spacing:.3px}
.b-ok{background:#1a3a1a;color:#3fb950;border:1px solid #238636}
.b-warn{background:#3a2e1f;color:#d29922;border:1px solid #bb8009}
.b-err{background:#3a1a1a;color:#f85149;border:1px solid #b91c1c}
.b-can{background:#1f1a3a;color:#bc8cff;border:1px solid #6e40c9}
.b-gray{background:#21262d;color:#8b949e;border:1px solid #30363d}
.sum{font-size:13px;color:var(--tx2);margin-top:12px;padding:10px 12px;background:var(--bg3);border-radius:6px;border:1px solid var(--bd)}
.loading,.empty{text-align:center;padding:48px;color:var(--tx2);font-size:14px}
.spin{display:inline-block;width:18px;height:18px;border:2px solid var(--bd);border-top-color:var(--ac);border-radius:50%;animation:sp .7s linear infinite;margin-right:8px;vertical-align:middle}
@keyframes sp{to{transform:rotate(360deg)}}
.err-box{background:#1a0a0a;border:1px solid #5a2020;border-radius:8px;padding:16px;color:#f85149;font-size:13px;margin-top:12px}
.row-menu{position:relative;display:inline-block}
.row-dropdown{display:none;position:absolute;right:0;top:100%;background:var(--bg2);border:1px solid var(--bd);border-radius:8px;min-width:150px;z-index:50;box-shadow:0 4px 20px rgba(0,0,0,.4);overflow:hidden}
.row-dropdown a{display:block;padding:10px 14px;font-size:13px;color:var(--tx);text-decoration:none;white-space:nowrap}
.row-dropdown a:hover{background:var(--bg3)}
.row-dropdown.open{display:block}
/* novos estilos */
input[type=checkbox]{width:15px;height:15px;accent-color:var(--ac);cursor:pointer;vertical-align:middle}
th.chk,td.chk{width:32px;padding-left:10px}
td.dt-dl{font-size:11px;color:var(--tx2);white-space:nowrap}
.mais-opcoes{font-size:12px;color:var(--ac);cursor:pointer;user-select:none;white-space:nowrap}
.mais-opcoes:hover{text-decoration:underline}
.extra-filters{display:none;flex-wrap:wrap;gap:10px;margin-top:8px;padding-top:8px;border-top:1px solid var(--bd)}
.extra-filters.open{display:flex}
.sel-bar{display:none;align-items:center;gap:10px;padding:9px 12px;background:var(--bg3);border:1px solid var(--bd);border-radius:8px;margin-top:10px;font-size:13px}
.sel-bar.on{display:flex}
@media(max-width:600px){.main{padding:12px}.filters{flex-direction:column}.fg{width:100%}}
/* ── DANFE Modal ──────────────────────────────────────────────── */
.danfe-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:100;justify-content:center;align-items:flex-start;padding:30px 10px;overflow-y:auto}
.danfe-overlay.on{display:flex}
.danfe-modal{background:var(--bg2);border:1px solid var(--bd);border-radius:12px;width:100%;max-width:900px;padding:0;overflow:hidden;box-shadow:0 8px 40px rgba(0,0,0,.6)}
.danfe-header{background:var(--bg3);padding:18px 24px;display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--bd)}
.danfe-header h2{font-size:16px;font-weight:700;color:#fff;margin:0;flex:1}
.danfe-close{background:none;border:none;color:var(--tx2);font-size:22px;cursor:pointer;padding:4px 8px;line-height:1}
.danfe-close:hover{color:#fff}
.danfe-body{padding:20px 24px;font-size:13px;color:var(--tx)}
.danfe-section{margin-bottom:20px}
.danfe-section h3{font-size:13px;font-weight:700;color:var(--ac);text-transform:uppercase;letter-spacing:.5px;margin:0 0 10px;padding-bottom:6px;border-bottom:1px solid var(--bd)}
.danfe-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 20px}
.danfe-grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px 20px}
.danfe-field{display:flex;flex-direction:column;gap:2px}
.danfe-field label{font-size:10px;color:var(--tx2);text-transform:uppercase;letter-spacing:.3px}
.danfe-field span{font-size:13px;color:var(--tx);word-break:break-all}
.danfe-field span.mono{font-family:monospace}
.danfe-table{width:100%;border-collapse:collapse;font-size:12px;margin-top:6px}
.danfe-table th{padding:8px 10px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:var(--tx2);background:var(--bg3);border-bottom:1px solid var(--bd);white-space:nowrap}
.danfe-table td{padding:7px 10px;border-bottom:1px solid var(--bd);color:var(--tx);vertical-align:top}
.danfe-table tr:hover td{background:rgba(255,255,255,.02)}
.danfe-table .r{text-align:right}
.danfe-totals{background:var(--bg3);border-radius:8px;padding:14px 18px;display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:8px}
.danfe-totals .tf{display:flex;flex-direction:column;gap:2px}
.danfe-totals .tf label{font-size:10px;color:var(--tx2);text-transform:uppercase}
.danfe-totals .tf span{font-size:14px;font-weight:600;color:#fff}
.danfe-info{background:var(--bg3);border-radius:8px;padding:12px 16px;font-size:12px;color:var(--tx2);white-space:pre-wrap;line-height:1.6;margin-top:8px}
.danfe-loading{text-align:center;padding:60px;color:var(--tx2)}
.danfe-loading .spin{margin-right:8px}
</style>
</head><body>

<div class="topbar">
  <h1>AJL <span>Admin</span></h1>
  <span id="env-tag" class="tag tag-hom">...</span>
  <span id="up" style="font-size:12px;color:var(--tx2)"></span>
  <div class="ml"></div>
  <a href="/admin/logout">Sair</a>
</div>

<div class="tabs">
  <div class="tab on" onclick="tab('sieg',this)">📄 SIEG</div>
  <div class="tab" onclick="tab('status',this)">⚙️ Status</div>
</div>

<div class="main">

<!-- ══ SIEG ══════════════════════════════════════════════════════ -->
<div id="p-sieg" class="pane on">
  <div class="subtabs">
    <div class="stab on" onclick="stab('emit',this)">📤 NF-e Emitidas</div>
    <div class="stab" onclick="stab('rec',this)">📥 NF-e Recebidas</div>
  </div>

  <!-- Emitidas — com seleção e download de XML/PDF (fonte: anexo Odoo + cofre SIEG) -->
  <div id="sp-emit">
    <div class="panel">
      <div class="ph"><h3>NF-e Emitidas pela AJL</h3>
        <button class="btn btn-o" onclick="loadEmit()">↻</button>
        <button class="btn btn-o" id="btn-zip-e" onclick="downloadEmitZip()" title="Baixar ZIP com os XMLs de todo o período filtrado">⬇ ZIP Período</button>
      </div>
      <div class="pb">
        <div class="filters">
          <div class="fg"><label>De</label><input type="date" id="e-di"></div>
          <div class="fg"><label>Até</label><input type="date" id="e-df"></div>
          <div class="fg"><label>Status</label>
            <select id="e-st">
              <option value="todos">Todos</option>
              <option value="autorizada">Autorizada</option>
              <option value="cancelada">Cancelada</option>
              <option value="pendente">Pendente</option>
              <option value="erro">Erro</option>
            </select>
          </div>
          <div class="fg"><label>Busca</label><input type="text" id="e-bq" placeholder="NFe 000..."></div>
          <div class="fg"><label>&nbsp;</label>
            <div class="bgroup">
              <button class="btn btn-o" onclick="preset('e',0)">Hoje</button>
              <button class="btn btn-o" onclick="preset('e',7)">7d</button>
              <button class="btn btn-o" onclick="preset('e',30)">30d</button>
              <button class="btn btn-o" onclick="preset('e',365)">Ano</button>
              <button class="btn btn-p" onclick="loadEmit()">Filtrar</button>
            </div>
          </div>
        </div>
        <div id="e-sum"></div>
        <div class="sel-bar" id="sel-bar-e">
          <span id="sel-count-e">0 selecionado(s)</span>
          <button class="btn btn-o" style="font-size:12px" onclick="dlXmlSelecionadosE()">⬇ XML Selecionados</button>
          <button class="btn btn-o" style="font-size:12px" onclick="dlPdfSelecionadosE()">⬇ PDF Selecionados</button>
          <button class="btn btn-o" style="font-size:12px" onclick="deselectAllE()">✕ Limpar</button>
        </div>
        <div id="e-tbl"><div class="empty">Selecione o período e clique em <b>Filtrar</b>.</div></div>
      </div>
    </div>
  </div>

  <!-- Recebidas — filtros no estilo SIEG -->
  <div id="sp-rec" style="display:none">
    <div class="panel">
      <div class="ph"><h3>Consulta SIEG — NF-e / Documentos Fiscais</h3>
        <button class="btn btn-o" onclick="loadRec()">↻</button>
        <button class="btn btn-xl" onclick="exportarExcel()" title="Exportar para Excel/CSV">📊 Exportar Excel</button>
        <button class="btn btn-o" id="btn-zip" onclick="downloadZip()" title="Baixar ZIP com os XMLs">⬇ ZIP</button>
      </div>
      <div class="pb">
        <div class="filters">
          <div class="fg"><label>Tipo do Arquivo</label>
            <select id="r-tipo">
              <option value="1">NF-e Recebidas (entradas)</option>
              <option value="2">NF-e Emitidas (cofre SIEG)</option>
              <option value="3">CT-e</option>
              <option value="4">NFS-e</option>
              <option value="6">NFC-e</option>
            </select>
          </div>
          <div class="fg"><label>Data Emissão (Inicial)</label><input type="date" id="r-di"></div>
          <div class="fg"><label>Data Emissão (Final)</label><input type="date" id="r-df"></div>
          <div class="fg"><label>CNPJ Dest.</label><input type="text" id="r-cnpj-dest" placeholder="00000000000000" style="min-width:150px"></div>
          <div class="fg"><label>CNPJ Emit.</label><input type="text" id="r-cnpj" placeholder="00000000000000" style="min-width:150px"></div>
          <div class="fg" style="align-self:flex-end">
            <a class="mais-opcoes" id="mais-link" onclick="toggleMaisOpcoes()">Mais Opções ▾</a>
          </div>
          <div class="fg"><label>&nbsp;</label>
            <div class="bgroup">
              <button class="btn btn-o" onclick="preset('r',0)">Hoje</button>
              <button class="btn btn-o" onclick="preset('r',7)">7d</button>
              <button class="btn btn-o" onclick="preset('r',30)">30d</button>
              <button class="btn btn-o" onclick="preset('r',365)">Ano</button>
              <button class="btn btn-p" onclick="loadRec()">🔍 Pesquisar</button>
            </div>
          </div>
        </div>
        <!-- Mais Opções (oculto por padrão) -->
        <div class="extra-filters" id="extra-filters">
          <div class="fg"><label>Nome Emitente</label><input type="text" id="r-emit" placeholder="Ex: Maximus, Ferragens..." style="min-width:180px"></div>
          <div class="fg"><label>Nome Destinatário</label><input type="text" id="r-dest-nome" placeholder="Ex: AJL, Comercio..." style="min-width:180px"></div>
        </div>
        <div id="r-info" style="font-size:12px;color:var(--tx2);margin-top:10px">
          Padrão: últimos 3 dias. Use os filtros ou botões para ampliar o período.
        </div>
        <div id="r-sum"></div>
        <div id="r-tbl"><div class="empty">Selecione o período e clique em <b>Pesquisar</b>.</div></div>
      </div>
    </div>
  </div>
</div>

<!-- ══ STATUS ════════════════════════════════════════════════════ -->
<div id="p-status" class="pane">
  <div class="panel">
    <div class="ph"><h3>⚙️ Status do Servidor</h3><button class="btn btn-o" onclick="loadStatus()">↻</button></div>
    <div class="pb"><div id="st-body"><div class="loading"><span class="spin"></span>Carregando...</div></div></div>
  </div>
</div>

</div><!-- /main -->

<!-- ── DANFE Modal ──────────────────────────────────────────────── -->
<div class="danfe-overlay" id="danfe-overlay" onclick="if(event.target===this)closeDanfe()">
  <div class="danfe-modal">
    <div class="danfe-header">
      <h2 id="danfe-title">DANFE</h2>
      <button class="danfe-close" onclick="closeDanfe()">&times;</button>
    </div>
    <div class="danfe-body" id="danfe-body">
      <div class="danfe-loading"><span class="spin"></span>Carregando DANFE...</div>
    </div>
  </div>
</div>

<script>
function today(){ return new Date().toISOString().slice(0,10); }
function daysAgo(n){ var d=new Date(); d.setDate(d.getDate()-n); return d.toISOString().slice(0,10); }
function fmtDate(s){ if(!s) return '—'; return new Date(s+'T12:00:00').toLocaleDateString('pt-BR'); }
function fmtVal(v){ if(v===null||v===undefined||v==='') return '—'; return 'R$ '+parseFloat(v).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}); }
function fmtChave(c){ if(!c||c.length<12) return c||'—'; return c.slice(0,6)+'…'+c.slice(-6); }

function badge(s){
  var map={autorizada:'ok',autorizado:'ok',cancelada:'can',cancelado:'can',cancelando:'warn',pendente:'warn',processando:'warn',erro:'err',error:'err'};
  var cls=map[(s||'').toLowerCase()]||'gray';
  return '<span class="b b-'+cls+'">'+(s||'—')+'</span>';
}

async function get(url){
  try{
    var ctrl=new AbortController();
    var t=setTimeout(()=>ctrl.abort(),28000);
    var r=await fetch(url,{credentials:'include',signal:ctrl.signal});
    clearTimeout(t);
    return await r.json();
  }catch(e){
    return {erro: e.name==='AbortError'?'Timeout — servidor demorou demais':e.message};
  }
}

function preset(pfx, days){
  var di=document.getElementById(pfx+'-di'), df=document.getElementById(pfx+'-df');
  df.value=today();
  di.value=days===0?today():daysAgo(days);
}

var loaded={};
function tab(name, el){
  document.querySelectorAll('.pane').forEach(p=>p.classList.remove('on'));
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('on'));
  document.getElementById('p-'+name).classList.add('on');
  el.classList.add('on');
  if(!loaded[name]){
    loaded[name]=true;
    if(name==='status') loadStatus();
  }
}

function stab(name, el){
  document.querySelectorAll('.stab').forEach(t=>t.classList.remove('on'));
  el.classList.add('on');
  document.getElementById('sp-emit').style.display = name==='emit'?'':'none';
  document.getElementById('sp-rec').style.display  = name==='rec' ?'':'none';
  // loadRec() só sob demanda (botão Pesquisar)
}

async function loadStatus(){
  var d=await get('/admin/api/status');
  document.getElementById('env-tag').textContent=d.ambiente||'?';
  document.getElementById('env-tag').className='tag '+(d.ambiente==='Produção'?'tag-prod':'tag-hom');
  var h=Math.floor((d.uptime_s||0)/3600), m=Math.floor(((d.uptime_s||0)%3600)/60);
  document.getElementById('up').textContent='Uptime '+h+'h '+m+'m';
  if(d.erro){document.getElementById('st-body').innerHTML='<div class="err-box">'+d.erro+'</div>';return;}
  document.getElementById('st-body').innerHTML=
    '<table><tr><th>Chave</th><th>Valor</th></tr>'+
    '<tr><td>Ambiente</td><td>'+badge(d.ambiente)+'</td></tr>'+
    '<tr><td>Uptime</td><td>'+h+'h '+m+'m</td></tr>'+
    '<tr><td>Timestamp</td><td>'+new Date(d.timestamp).toLocaleString('pt-BR')+'</td></tr>'+
    '</table>';
}

async function loadEmit(){
  document.getElementById('e-tbl').innerHTML='<div class="loading"><span class="spin"></span>Buscando no Odoo...</div>';
  document.getElementById('e-sum').innerHTML='';
  var di=document.getElementById('e-di').value;
  var df=document.getElementById('e-df').value;
  var st=document.getElementById('e-st').value;
  var bq=document.getElementById('e-bq').value;
  var url='/admin/api/sieg/emitidas?status='+encodeURIComponent(st||'todos');
  if(di) url+='&dataInicio='+di;
  if(df) url+='&dataFim='+df;
  if(bq) url+='&busca='+encodeURIComponent(bq);
  var d=await get(url);
  if(d.erro){ document.getElementById('e-tbl').innerHTML='<div class="err-box">❌ '+d.erro+'</div>'; return; }
  var reg=d.registros||[];
  if(!reg.length){ document.getElementById('e-tbl').innerHTML='<div class="empty">Nenhuma NF-e encontrada.</div>'; return; }
  var tot=reg.reduce((a,r)=>a+(parseFloat(r.valor)||0),0);
  document.getElementById('e-sum').innerHTML='<div class="sum">'+reg.length+' nota(s) &nbsp;·&nbsp; Total: <b>'+fmtVal(tot)+'</b></div>';
  var html='<div class="tw"><table id="e-table"><thead><tr><th class="chk"><input type="checkbox" id="chk-all-e" onclick="toggleAllE(this)" title="Selecionar todos"></th><th>#</th><th>Fatura</th><th>Cliente</th><th>Data</th><th>Valor</th><th>Status</th><th>Protocolo</th><th>Chave</th><th>Download</th></tr></thead><tbody>';
  reg.forEach((r,i)=>{
    var ce=(r.chave||'').replace(/"/g,'');
    var xmlUrl='/admin/api/sieg/xml-emitida/'+r.id;
    var pdfUrl='/admin/api/sieg/pdf-emitida/'+r.id;
    html+='<tr>';
    html+='<td class="chk"><input type="checkbox" class="row-chk-e" data-id="'+r.id+'" data-chave="'+ce+'" onchange="updateSelBarE()"></td>';
    html+='<td style="color:var(--tx2);font-size:12px">'+(i+1)+'</td>';
    html+='<td style="font-family:monospace;font-size:12px">'+r.numero+'</td>';
    html+='<td>'+r.cliente+'</td>';
    html+='<td>'+fmtDate(r.data)+'</td>';
    html+='<td>'+fmtVal(r.valor)+'</td>';
    html+='<td>'+badge(r.status)+'</td>';
    html+='<td style="font-family:monospace;font-size:11px;color:var(--tx2)">'+(r.protocolo||'—')+'</td>';
    html+='<td style="font-family:monospace;font-size:11px;color:var(--tx2)" title="'+(r.chave||'')+'">'+fmtChave(r.chave)+'</td>';
    if(r.chave){
      html+='<td><div class="row-menu">'
        +'<button class="btn btn-o" style="padding:4px 10px;font-size:12px" onclick="toggleMenu(this)">⋯</button>'
        +'<div class="row-dropdown">'
        +'<a href="#" class="dl-link" data-url="'+xmlUrl+'" data-file="NFe_'+ce+'.xml">⬇ Baixar XML</a>'
        +'<a href="#" class="dl-link" data-url="'+pdfUrl+'" data-file="NFe_'+ce+'.pdf">⬇ Baixar PDF</a>'
        +'<a href="#" class="ver-danfe-link" data-chave="'+ce+'" data-url="'+xmlUrl+'">📋 Ver DANFE</a>'
        +'</div></div></td>';
    } else { html+='<td>—</td>'; }
    html+='</tr>';
  });
  html+='</tbody></table></div>';
  document.getElementById('e-tbl').innerHTML=html;
  deselectAllE();
}

// ── Seleção/downloads da aba Emitidas ─────────────────────────────
function updateSelBarE(){
  var chks=document.querySelectorAll('.row-chk-e:checked');
  var bar=document.getElementById('sel-bar-e');
  var cnt=document.getElementById('sel-count-e');
  if(cnt) cnt.textContent=chks.length+' selecionado(s)';
  if(bar) bar.classList.toggle('on', chks.length>0);
}
function toggleAllE(chkAll){
  document.querySelectorAll('.row-chk-e').forEach(function(c){c.checked=chkAll.checked;});
  updateSelBarE();
}
function deselectAllE(){
  document.querySelectorAll('.row-chk-e').forEach(function(c){c.checked=false;});
  var a=document.getElementById('chk-all-e'); if(a) a.checked=false;
  updateSelBarE();
}
async function idsSelecionadosE(){
  return Array.from(document.querySelectorAll('.row-chk-e:checked'))
    .map(function(c){return parseInt(c.dataset.id);}).filter(Boolean);
}
async function dlXmlSelecionadosE(){
  var ids=await idsSelecionadosE();
  if(!ids.length){alert('Nenhuma nota selecionada.');return;}
  var cnt=document.getElementById('sel-count-e'); var orig=cnt?cnt.textContent:'';
  if(cnt) cnt.textContent='Gerando ZIP com '+ids.length+' XML(s)...';
  try{
    var resp=await fetch('/admin/api/sieg/emitidas-xml-zip',{
      method:'POST',credentials:'include',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ids:ids})
    });
    if(!resp.ok){
      var err=await resp.json().catch(function(){return {erro:'Erro '+resp.status};});
      alert('Erro ao gerar ZIP: '+(err.erro||resp.status));
    } else {
      saveBlob(await resp.blob(),'nfe-emitidas-selecionadas-'+new Date().toISOString().slice(0,10)+'.zip');
    }
  }catch(e){alert('Erro: '+e.message);}
  if(cnt) cnt.textContent=orig;
  updateSelBarE();
}
async function dlPdfSelecionadosE(){
  var ids=await idsSelecionadosE();
  if(!ids.length){alert('Nenhuma nota selecionada.');return;}
  var cnt=document.getElementById('sel-count-e'); var orig=cnt?cnt.textContent:'';
  if(cnt) cnt.textContent='Gerando ZIP com '+ids.length+' PDF(s)...';
  try{
    var resp=await fetch('/admin/api/sieg/pdf-zip',{
      method:'POST',credentials:'include',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ids:ids})
    });
    if(!resp.ok){
      var err=await resp.json().catch(function(){return {erro:'Erro '+resp.status};});
      alert('Erro ao gerar ZIP: '+(err.erro||resp.status));
    } else {
      saveBlob(await resp.blob(),'danfe-emitidas-'+new Date().toISOString().slice(0,10)+'.zip');
    }
  }catch(e){alert('Erro: '+e.message);}
  if(cnt) cnt.textContent=orig;
  updateSelBarE();
}
async function downloadEmitZip(){
  var di=document.getElementById('e-di').value;
  var df=document.getElementById('e-df').value;
  var st=document.getElementById('e-st').value;
  var bq=document.getElementById('e-bq').value;
  var url='/admin/api/sieg/emitidas-zip?';
  if(di) url+='dataInicio='+di+'&';
  if(df) url+='dataFim='+df+'&';
  if(st&&st!=='todos') url+='status='+encodeURIComponent(st)+'&';
  if(bq) url+='busca='+encodeURIComponent(bq)+'&';
  await downloadFile(url,'nfe-emitidas-'+(di||'inicio')+'-a-'+(df||today())+'.zip');
}
function saveBlob(blob, filename){
  var a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download=filename;
  document.body.appendChild(a);a.click();
  setTimeout(function(){URL.revokeObjectURL(a.href);document.body.removeChild(a);},1000);
}

function downloadZip(){
  var di=document.getElementById('r-di').value;
  var df=document.getElementById('r-df').value;
  var tipo=document.getElementById('r-tipo').value;
  var url='/admin/api/sieg/download-zip?tipoXml='+tipo;
  if(di) url+='&dataInicio='+di;
  if(df) url+='&dataFim='+df;
  var a=document.createElement('a');
  a.href=url; a.download=''; document.body.appendChild(a); a.click(); document.body.removeChild(a);
}

async function loadRec(){
  document.getElementById('r-tbl').innerHTML='<div class="loading"><span class="spin"></span>Consultando SIEG...</div>';
  document.getElementById('r-sum').innerHTML='';
  var di=document.getElementById('r-di').value;
  var df=document.getElementById('r-df').value;
  var tipo=document.getElementById('r-tipo').value;
  var cnpj=(document.getElementById('r-cnpj')||{}).value||'';
  var cnpjDest=(document.getElementById('r-cnpj-dest')||{}).value||'';
  var emitNome=(document.getElementById('r-emit')||{}).value||'';
  var destNome=(document.getElementById('r-dest-nome')||{}).value||'';
  var url='/admin/api/sieg/recebidas?tipoXml='+tipo;
  if(di) url+='&dataInicio='+di;
  if(df) url+='&dataFim='+df;
  if(cnpj.replace(/\D/g,'')) url+='&cnpjEmitente='+encodeURIComponent(cnpj.replace(/\D/g,''));
  if(cnpjDest.replace(/\D/g,'')) url+='&cnpjDestinatario='+encodeURIComponent(cnpjDest.replace(/\D/g,''));
  if(emitNome.trim()) url+='&nomeEmitente='+encodeURIComponent(emitNome.trim());
  if(destNome.trim()) url+='&nomeDestinatario='+encodeURIComponent(destNome.trim());

  var d=await get(url);
  if(d.erro){ document.getElementById('r-tbl').innerHTML='<div class="err-box">⚠️ '+d.erro+'</div>'; return; }
  var reg=d.registros||[];
  if(!reg.length){ document.getElementById('r-tbl').innerHTML='<div class="empty">Nenhuma NF-e encontrada.</div>'; return; }

  var tot=reg.reduce((a,r)=>a+(parseFloat(r.valor)||0),0);
  document.getElementById('r-sum').innerHTML='<div class="sum">'+reg.length+' nota(s) &nbsp;·&nbsp; Total: <b>'+fmtVal(tot)+'</b></div>';

  var tipoAtual=tipo;
  var dtDl=new Date().toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});

  var html='<div class="sel-bar" id="sel-bar">'
    +'<span id="sel-count">0 selecionado(s)</span>'
    +'<button class="btn btn-o" style="font-size:12px" onclick="dlSelecionados()">⬇ XML Selecionados</button>'
    +'<button class="btn btn-o" style="font-size:12px" onclick="dlSelecionadosPdf()">⬇ PDF Selecionados</button>'
    +'<button class="btn btn-o" style="font-size:12px" onclick="deselectAll()">✕ Limpar</button>'
    +'</div>';

  html+='<div class="tw"><table id="r-table"><thead><tr>'
    +'<th class="chk"><input type="checkbox" id="chk-all" onclick="toggleAll(this)" title="Selecionar todos"></th>'
    +'<th>Tipo</th><th>Nº</th><th>Rz. Emit.</th><th>CNPJ Emit.</th>'
    +'<th>Data de Emi.</th><th>CNPJ Dest.</th><th>Destinatário</th>'
    +'<th>Valor</th><th>Dt. do Download</th><th>Chave</th><th>+Detalhes</th>'
    +'</tr></thead><tbody>';

  reg.forEach(function(r){
    var xmlUrl='/admin/api/sieg/xml/'+(r.chave||'')+'?tipoXml='+tipoAtual;
    var pdfUrl='/admin/api/sieg/pdf/'+(r.chave||'')+'?tipoXml='+tipoAtual;
    var ce=(r.chave||'').replace(/"/g,'');
    html+='<tr>';
    html+='<td class="chk"><input type="checkbox" class="row-chk" data-chave="'+ce+'" data-tipo="'+tipoAtual+'" onchange="updateSelBar()"></td>';
    html+='<td><span class="b b-ok" style="font-size:10px">'+(r.tipo||'NF-e')+'</span></td>';
    html+='<td style="font-family:monospace;font-weight:600">'+(r.numero||'—')+'</td>';
    html+='<td style="max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+(r.emitente||'')+'">'+(r.emitente||'—')+'</td>';
    html+='<td style="font-family:monospace;font-size:12px">'+(r.cnpjEmitente||'—')+'</td>';
    html+='<td>'+fmtDate(r.dataEmissao)+'</td>';
    html+='<td style="font-family:monospace;font-size:12px">'+(r.cnpjDestinatario||'—')+'</td>';
    html+='<td style="max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+(r.destinatario||'')+'">'+(r.destinatario||'—')+'</td>';
    html+='<td style="font-weight:600">'+fmtVal(r.valor)+'</td>';
    html+='<td class="dt-dl">'+dtDl+'</td>';
    html+='<td style="font-family:monospace;font-size:11px;color:var(--tx2)" title="'+(r.chave||'')+'">'+fmtChave(r.chave)+'</td>';
    html+='<td>';
    if(r.chave){
      html+='<div class="row-menu">'
        +'<button class="btn btn-o" style="padding:4px 10px;font-size:12px" onclick="toggleMenu(this)">⋯</button>'
        +'<div class="row-dropdown">'
        +'<a href="#" class="dl-link" data-url="'+xmlUrl+'" data-file="NFe_'+ce+'.xml">⬇ Baixar XML</a>'
        +'<a href="#" class="dl-link" data-url="'+pdfUrl+'" data-file="NFe_'+ce+'.pdf">⬇ Baixar PDF</a>'
        +'<a href="#" class="ver-danfe-link" data-chave="'+ce+'" data-tipo="'+tipoAtual+'">📋 Ver DANFE</a>'
        +'</div></div>';
    } else { html+='—'; }
    html+='</td></tr>';
  });
  html+='</tbody></table></div>';
  document.getElementById('r-tbl').innerHTML=html;
  updateSelBar();
}

// ── Download via fetch ────────────────────────────────────────────
async function downloadFile(url, filename){
  try {
    var r = await fetch(url, { credentials: 'include' });
    if(!r.ok){ var e=await r.json().catch(()=>({erro:'Erro '+r.status})); alert('Erro: '+(e.erro||r.status)); return; }
    var blob = await r.blob();
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function(){ URL.revokeObjectURL(a.href); document.body.removeChild(a); }, 1000);
  } catch(e){ alert('Erro ao baixar: '+e.message); }
}

// ── Mais Opções ───────────────────────────────────────────────────
function toggleMaisOpcoes(){
  var ef=document.getElementById('extra-filters');
  var ml=document.getElementById('mais-link');
  if(!ef) return;
  var open=ef.classList.toggle('open');
  if(ml) ml.textContent=open?'Menos Opções ▴':'Mais Opções ▾';
}

// ── Seleção de linhas ─────────────────────────────────────────────
function updateSelBar(){
  var chks=document.querySelectorAll('.row-chk:checked');
  var bar=document.getElementById('sel-bar');
  var cnt=document.getElementById('sel-count');
  if(cnt) cnt.textContent=chks.length+' selecionado(s)';
  if(bar) bar.classList.toggle('on', chks.length>0);
}
function toggleAll(chkAll){
  document.querySelectorAll('.row-chk').forEach(function(c){c.checked=chkAll.checked;});
  updateSelBar();
}
function deselectAll(){
  document.querySelectorAll('.row-chk').forEach(function(c){c.checked=false;});
  var a=document.getElementById('chk-all'); if(a) a.checked=false;
  updateSelBar();
}
async function dlSelecionados(){
  var chks=Array.from(document.querySelectorAll('.row-chk:checked'));
  if(!chks.length){alert('Nenhuma nota selecionada.');return;}
  for(var c of chks){
    var chave=c.dataset.chave, tipo=c.dataset.tipo||'1';
    await downloadFile('/admin/api/sieg/xml/'+chave+'?tipoXml='+tipo,'NFe_'+chave+'.xml');
    await new Promise(function(r){setTimeout(r,400);});
  }
}

async function dlSelecionadosPdf(){
  var chks=Array.from(document.querySelectorAll('.row-chk:checked'));
  if(!chks.length){alert('Nenhuma nota selecionada.');return;}
  var cnt=document.getElementById('sel-count');
  var orig=cnt?cnt.textContent:'';
  if(cnt) cnt.textContent='Gerando ZIP com '+chks.length+' PDF(s)...';
  var chaves=chks.map(function(c){return c.dataset.chave;}).filter(Boolean);
  var tipo=(chks[0]&&chks[0].dataset.tipo)||'1';
  try{
    var resp=await fetch('/admin/api/sieg/pdf-zip',{
      method:'POST',
      credentials:'include',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({chaves:chaves,tipoXml:parseInt(tipo)})
    });
    if(!resp.ok){
      var err=await resp.json().catch(function(){return {erro:'Erro '+resp.status};});
      alert('Erro ao gerar ZIP: '+(err.erro||resp.status));
    } else {
      var blob=await resp.blob();
      var a=document.createElement('a');
      a.href=URL.createObjectURL(blob);
      a.download='danfe-'+new Date().toISOString().slice(0,10)+'.zip';
      document.body.appendChild(a);a.click();
      setTimeout(function(){URL.revokeObjectURL(a.href);document.body.removeChild(a);},1000);
    }
  }catch(e){alert('Erro: '+e.message);}
  if(cnt) cnt.textContent=orig;
  updateSelBar();
}

// ── Exportar Excel (CSV UTF-8) ────────────────────────────────────
function exportarExcel(){
  var tbl=document.getElementById('r-table');
  if(!tbl){alert('Faça uma consulta primeiro.');return;}
  var rows=tbl.querySelectorAll('tr'), csv=[];
  rows.forEach(function(row){
    var cells=row.querySelectorAll('th,td'), line=[];
    cells.forEach(function(cell,idx){
      if(idx===0||idx===cells.length-1) return;
      line.push('"'+cell.innerText.replace(/"/g,'""').replace(/\\n/g,' ')+'"');
    });
    if(line.length) csv.push(line.join(';'));
  });
  var blob=new Blob(['\\uFEFF'+csv.join('\\n')],{type:'text/csv;charset=utf-8;'});
  var a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download='sieg-nfe-'+new Date().toISOString().slice(0,10)+'.csv';
  document.body.appendChild(a);a.click();
  setTimeout(function(){URL.revokeObjectURL(a.href);document.body.removeChild(a);},1000);
}

// ── Menu dropdown por linha ───────────────────────────────────────
function toggleMenu(btn){
  var dd=btn.nextElementSibling;
  var isOpen=dd.classList.contains('open');
  document.querySelectorAll('.row-dropdown.open').forEach(function(el){el.classList.remove('open');});
  if(!isOpen) dd.classList.add('open');
}
document.addEventListener('click',function(e){
  var dlLink = e.target.closest('.dl-link');
  if(dlLink){
    e.preventDefault();
    downloadFile(dlLink.dataset.url, dlLink.dataset.file);
    document.querySelectorAll('.row-dropdown.open').forEach(function(el){el.classList.remove('open');});
    return;
  }
  var danfeLink = e.target.closest('.ver-danfe-link');
  if(danfeLink){
    e.preventDefault();
    verDanfe(danfeLink.dataset.chave, danfeLink.dataset.tipo||'1', danfeLink.dataset.url);
    document.querySelectorAll('.row-dropdown.open').forEach(function(el){el.classList.remove('open');});
    return;
  }
  if(!e.target.closest('.row-menu')) document.querySelectorAll('.row-dropdown.open').forEach(function(el){el.classList.remove('open');});
});

async function setupOdooActions(){
  var pass=document.getElementById('odoo-pass').value.trim();
  if(!pass){alert('Informe a senha do Odoo.');return;}
  var btn=document.getElementById('btn-setup-odoo');
  var res=document.getElementById('setup-result');
  btn.disabled=true; btn.textContent='Criando...'; res.innerHTML='';
  try{
    var r=await fetch('/admin/api/setup-odoo-actions',{
      method:'POST', credentials:'include',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({odoo_password:pass})
    });
    var d=await r.json();
    if(d.sucesso){
      res.innerHTML='<div style="background:#0a3d1f;color:#4ade80;padding:12px;border-radius:6px">'
        +'<b>OK!</b> '+d.msg+'<br><br>'
        +(d.acoes.cancelar_boleto?'Cancelar Boleto: '+d.acoes.cancelar_boleto+'<br>':'')
        +(d.acoes.cron_extrato?'Cron Extrato: '+d.acoes.cron_extrato+'<br>':'')
        +'<br><span style="color:#fbbf24;font-size:11px">Render: '+d.lembrete_render+'</span>'
        +'</div>';
    }else{
      res.innerHTML='<div style="background:#3d0a0a;color:#f87171;padding:12px;border-radius:6px"><b>Erro:</b> '+d.erro+'</div>';
    }
  }catch(e){
    res.innerHTML='<div style="background:#3d0a0a;color:#f87171;padding:12px;border-radius:6px"><b>Erro:</b> '+e.message+'</div>';
  }
  btn.disabled=false; btn.textContent='Criar Ações no Odoo';
}

// ── DANFE Modal ──────────────────────────────────────────────────
function closeDanfe(){
  document.getElementById('danfe-overlay').classList.remove('on');
}

function danfeField(label, val, mono){
  return '<div class="danfe-field"><label>'+label+'</label><span'+(mono?' class="mono"':'')+'>'+(val||'—')+'</span></div>';
}

function danfeFmtCnpj(v){
  if(!v) return '—';
  v=v.replace(/\D/g,'');
  if(v.length===14) return v.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/,'$1.$2.$3/$4-$5');
  if(v.length===11) return v.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/,'$1.$2.$3-$4');
  return v;
}

function danfeFmtVal(v){
  if(v===null||v===undefined||v==='') return '—';
  return 'R$ '+parseFloat(v).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
}

async function verDanfe(chave, tipo, xmlUrlOverride){
  var overlay=document.getElementById('danfe-overlay');
  var body=document.getElementById('danfe-body');
  var title=document.getElementById('danfe-title');
  title.textContent='DANFE — '+chave;
  body.innerHTML='<div class="danfe-loading"><span class="spin"></span>Carregando DANFE...</div>';
  overlay.classList.add('on');

  try{
    var xmlUrl=xmlUrlOverride||('/admin/api/sieg/xml/'+chave+'?tipoXml='+tipo);
    var resp=await fetch(xmlUrl,{credentials:'include'});
    if(!resp.ok){ body.innerHTML='<div class="err-box">⚠️ Erro ao buscar XML (HTTP '+resp.status+')</div>'; return; }
    var xmlText=await resp.text();

    var parser=new DOMParser();
    var doc=parser.parseFromString(xmlText,'text/xml');

    var nfe=doc.querySelector('nfe\\:infNFe, infNFe')||doc.getElementsByTagName('infNFe')[0];
    if(!nfe){
      var nfeProc=doc.querySelector('nfeProc');
      if(nfeProc) nfe=nfeProc.querySelector('nfe\\:infNFe, infNFe')||nfeProc.getElementsByTagName('infNFe')[0];
    }
    if(!nfe){ body.innerHTML='<div class="err-box">⚠️ XML não contém infNFe</div>'; return; }

    function q(tag){
      var m=nfe.querySelector('nfe\\:'+tag);
      if(m) return m;
      var els=nfe.getElementsByTagName(tag);
      return els.length?els[0]:null;
    }
    function qt(tag){ var e=q(tag); return e?e.textContent:''; }

    // Ide
    var nNF=qt('nNF'), serie=qt('serie'), dhEmi=qt('dhEmi'), natOp=qt('natOp'), mod=qt('mod'), tpNF=qt('tpNF');
    var cUF=qt('cUF'), cNF=qt('cNF');

    // Emitente
    var emitRz=qt('xNomeEmit')||qt('xNome');
    var emitCnpj=q('CNPJEmit')?q('CNPJEmit').textContent:(q('CPFEmit')?q('CPFEmit').textContent:'');
    var emitIE=qt('IEemit')||'';
    var emitLgr=qt('xLgrEmit')||qt('xLgr')||'', emitNro=qt('nroEmit')||qt('nro')||'', emitCpl=qt('xCplEmit')||qt('xCpl')||'', emitBairro=qt('xBairroEmit')||qt('xBairro')||'', emitCMun=qt('cMunEmit')||qt('cMun')||'', emitXMun=qt('xMunEmit')||qt('xMun')||'', emitUF=qt('UFEmit')||qt('UF')||'', emitCEP=qt('CEPEmit')||qt('CEP')||'';
    var emitEnd=emitLgr+(emitNro?', '+emitNro:'')+(emitCpl?' - '+emitCpl:'')+', '+emitBairro+', '+emitXMun+'/'+emitUF+(emitCEP?' — CEP '+emitCEP:'');

    // Destinatário
    var destRz=qt('xNomeDest')||'';
    var destCnpjEl=q('CNPJDest'); if(!destCnpjEl) destCnpjEl=q('CPFDest');
    var destCnpj=destCnpjEl?destCnpjEl.textContent:'';
    var destIE=qt('IEDest')||'';
    var destLgr=qt('xLgrDest')||'', destNro=qt('nroDest')||'', destCpl=qt('xCplDest')||'', destBairro=qt('xBairroDest')||'', destXMun=qt('xMunDest')||'', destUF=qt('UFDest')||'', destCEP=qt('CEPDest')||'';
    var destEnd=destLgr+(destNro?', '+destNro:'')+(destCpl?' - '+destCpl:'')+', '+destBairro+', '+destXMun+'/'+destUF+(destCEP?' — CEP '+destCEP:'');

    // Produtos
    var dets=nfe.querySelectorAll('nfe\\:det, det');
    if(!dets.length){
      var detsColl=nfe.getElementsByTagName('det');
      dets=detsColl;
    }
    var prodsHtml='';
    for(var i=0;i<dets.length;i++){
      var det=dets[i];
      var prodEl=det.querySelector('nfe\\:prod, prod');
      if(!prodEl) prodEl=det.getElementsByTagName('prod')[0];
      if(!prodEl) continue;
      function pq(tag){ var e=prodEl.querySelector('nfe\\:'+tag); if(!e) e=prodEl.getElementsByTagName(tag)[0]; return e?e.textContent:''; }

      var impostoEl=det.querySelector('nfe\\:imposto, imposto');
      if(!impostoEl) impostoEl=det.getElementsByTagName('imposto')[0];
      function iq(tag){ if(!impostoEl) return ''; var e=impostoEl.querySelector('nfe\\:'+tag); if(!e) e=impostoEl.getElementsByTagName(tag)[0]; return e?e.textContent:''; }

      var icmsBase=iq('vBC')||'';
      var icmsVal=iq('vICMS')||'';
      var icmsAliq=iq('pICMS')||'';
      var ipiVal=iq('vIPI')||iq('vIPIST')||'';

      prodsHtml+='<tr>'
        +'<td>'+pq('cProd')+'</td>'
        +'<td style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+pq('xProd')+'">'+pq('xProd')+'</td>'
        +'<td class="r">'+pq('NCM')+'</td>'
        +'<td class="r">'+pq('CFOP')+'</td>'
        +'<td>'+pq('uCom')+'</td>'
        +'<td class="r">'+pq('qCom')+'</td>'
        +'<td class="r">'+danfeFmtVal(pq('vUnCom'))+'</td>'
        +'<td class="r" style="font-weight:600">'+danfeFmtVal(pq('vProd'))+'</td>'
        +'<td class="r">'+danfeFmtVal(icmsBase)+'</td>'
        +'<td class="r">'+danfeFmtVal(icmsVal)+'</td>'
        +'<td class="r">'+danfeFmtVal(ipiVal)+'</td>'
        +'<td class="r">'+icmsAliq+'%</td>'
        +'</tr>';
    }

    // Totais
    var icmsTot=q('ICMSTot');
    function tq(tag){ if(!icmsTot) return ''; var e=icmsTot.querySelector('nfe\\:'+tag); if(!e) e=icmsTot.getElementsByTagName(tag)[0]; return e?e.textContent:''; }
    var vBC=tq('vBC'), vICMS=tq('vICMS'), vProd=tq('vProd'), vIPI=tq('vIPI'), vNF=tq('vNF'), vST=tq('vST'), vPIS=tq('vPIS'), vCOFINS=tq('vCOFINS'), vDesc=tq('vDesc'), vFrete=tq('vFrete'), vSeg=tq('vSeg'), vOutro=tq('vOutro');

    // Transportadora
    var transpRz=qt('xNomeTrans')||'';
    var transpCnpj=q('CNPJTrans')?q('CNPJTrans').textContent:(q('CPFTrans')?q('CPFTrans').textContent:'');
    var transpIE=qt('IETrans')||'';
    var transpEnd=qt('xEnderTrans')||'';
    var transpUF=qt('UFTrans')||'';
    var transpMun=qt('xMunTrans')||'';
    var modFrete=qt('modFrete')||'';

    // Volumes
    var volEls=nfe.querySelectorAll('nfe\\:vol, vol');
    if(!volEls.length) volEls=nfe.getElementsByTagName('vol');
    var volHtml='';
    for(var vi=0;vi<volEls.length;vi++){
      var vol=volEls[vi];
      function vq(tag){ var e=vol.querySelector('nfe\\:'+tag); if(!e) e=vol.getElementsByTagName(tag)[0]; return e?e.textContent:''; }
      volHtml+='<div class="danfe-grid3">'
        +danfeField('Quantidade',vq('qVol'))
        +danfeField('Espécie',vq('esp'))
        +danfeField('Marca',vq('marca'))
        +'</div><div class="danfe-grid3">'
        +danfeField('Peso Bruto',vq('pesoB')?vq('pesoB')+' kg':'')
        +danfeField('Peso Líquido',vq('pesoL')?vq('pesoL')+' kg':'')
        +danfeField('Numeração',vq('nVol'))
        +'</div>';
    }

    // Fatura / Duplicatas
    var fatEl=nfe.querySelector('nfe\\:fat, fat');
    if(!fatEl) fatEl=nfe.getElementsByTagName('fat')[0];
    var fatNum='',fatVOrig='',fatVDesc='',fatVLiq='';
    if(fatEl){
      function fq(tag){ var e=fatEl.querySelector('nfe\\:'+tag); if(!e) e=fatEl.getElementsByTagName(tag)[0]; return e?e.textContent:''; }
      fatNum=fq('nFat'); fatVOrig=fq('vOrig'); fatVDesc=fq('vDesc'); fatVLiq=fq('vLiq');
    }
    var dupEls=nfe.querySelectorAll('nfe\\:dup, dup');
    if(!dupEls.length) dupEls=nfe.getElementsByTagName('dup');
    var dupHtml='';
    for(var di2=0;di2<dupEls.length;di2++){
      var dup=dupEls[di2];
      function dq2(tag){ var e=dup.querySelector('nfe\\:'+tag); if(!e) e=dup.getElementsByTagName(tag)[0]; return e?e.textContent:''; }
      dupHtml+='<tr><td>'+dq2('nDup')+'</td><td>'+(dq2('dVenc')?new Date(dq2('dVenc')+'T12:00:00').toLocaleDateString('pt-BR'):'—')+'</td><td class="r" style="font-weight:600">'+danfeFmtVal(dq2('vDup'))+'</td></tr>';
    }

    // Info Complementares
    var infCpl=qt('infCpl')||'';

    // Protocolo
    var protoEl=doc.querySelector('nfe\\:protNFe, protNFe');
    if(!protoEl) protoEl=doc.getElementsByTagName('protNFe')[0];
    var nProt='',dhRecbto='';
    if(protoEl){
      var infProt=protoEl.querySelector('nfe\\:infProt, infProt')||protoEl.getElementsByTagName('infProt')[0];
      if(infProt){
        var npEl=infProt.querySelector('nfe\\:nProt, nProt')||infProt.getElementsByTagName('nProt')[0];
        var dhEl=infProt.querySelector('nfe\\:dhRecbto, dhRecbto')||infProt.getElementsByTagName('dhRecbto')[0];
        if(npEl) nProt=npEl.textContent;
        if(dhEl) dhRecbto=dhEl.textContent;
      }
    }

    // Build HTML
    var h='';
    // Header section
    h+='<div class="danfe-section"><h3>Identificação da NF-e</h3>'
      +'<div class="danfe-grid">'
      +danfeField('Número',nNF,true)
      +danfeField('Série',serie)
      +danfeField('Chave de Acesso',chave,true)
      +danfeField('Protocolo',nProt,true)
      +danfeField('Data Emissão',dhEmi?new Date(dhEmi).toLocaleString('pt-BR'):'—')
      +danfeField('Natureza Operação',natOp)
      +danfeField('Modelo',mod)
      +danfeField('Tipo',tpNF==='0'?'Entrada':tpNF==='1'?'Saída':tpNF)
      +'</div></div>';

    // Emitente
    h+='<div class="danfe-section"><h3>Emitente</h3>'
      +'<div class="danfe-grid">'
      +danfeField('Razão Social',emitRz)
      +danfeField('CNPJ/CPF',danfeFmtCnpj(emitCnpj),true)
      +danfeField('IE',emitIE,true)
      +danfeField('Endereço',emitEnd)
      +'</div></div>';

    // Destinatário
    h+='<div class="danfe-section"><h3>Destinatário</h3>'
      +'<div class="danfe-grid">'
      +danfeField('Razão Social',destRz)
      +danfeField('CNPJ/CPF',danfeFmtCnpj(destCnpj),true)
      +danfeField('IE',destIE,true)
      +danfeField('Endereço',destEnd)
      +'</div></div>';

    // Produtos
    if(prodsHtml){
      h+='<div class="danfe-section"><h3>Produtos / Serviços</h3>'
        +'<div style="overflow-x:auto"><table class="danfe-table"><thead><tr>'
        +'<th>Código</th><th>Descrição</th><th>NCM</th><th>CFOP</th><th>Un</th><th>Qtd</th><th>V.Unit</th><th>V.Total</th><th>BC ICMS</th><th>V.ICMS</th><th>V.IPI</th><th>Alíq</th>'
        +'</tr></thead><tbody>'+prodsHtml+'</tbody></table></div></div>';
    }

    // Totais
    h+='<div class="danfe-section"><h3>Totais</h3>'
      +'<div class="danfe-totals">'
      +'<div class="tf"><label>Base ICMS</label><span>'+danfeFmtVal(vBC)+'</span></div>'
      +'<div class="tf"><label>Valor ICMS</label><span>'+danfeFmtVal(vICMS)+'</span></div>'
      +'<div class="tf"><label>Valor Produtos</label><span>'+danfeFmtVal(vProd)+'</span></div>'
      +'<div class="tf"><label>Valor IPI</label><span>'+danfeFmtVal(vIPI)+'</span></div>'
      +'<div class="tf"><label>Valor ST</label><span>'+danfeFmtVal(vST)+'</span></div>'
      +'<div class="tf"><label>Desconto</label><span>'+danfeFmtVal(vDesc)+'</span></div>'
      +'<div class="tf"><label>Frete</label><span>'+danfeFmtVal(vFrete)+'</span></div>'
      +'<div class="tf"><label>Seguro</label><span>'+danfeFmtVal(vSeg)+'</span></div>'
      +'<div class="tf"><label>Outras Despesas</label><span>'+danfeFmtVal(vOutro)+'</span></div>'
      +'<div class="tf" style="grid-column:span 2"><label>VALOR TOTAL DA NOTA</label><span style="color:#3fb950;font-size:16px">'+danfeFmtVal(vNF)+'</span></div>'
      +'</div></div>';

    // Transportadora
    var modFreteMap={'0':'Por conta do emitente (CIF)','1':'Por conta do destinatário (FOB)','2':'Por conta de terceiros','9':'Sem frete'};
    h+='<div class="danfe-section"><h3>Transportadora / Frete</h3>'
      +'<div class="danfe-grid">'
      +danfeField('Razão Social',transpRz)
      +danfeField('CNPJ/CPF',danfeFmtCnpj(transpCnpj),true)
      +danfeField('IE',transpIE,true)
      +danfeField('Modalidade Frete',modFreteMap[modFrete]||modFrete)
      +danfeField('Endereço',transpEnd+(transpMun?' — '+transpMun:'')+(transpUF?'/'+transpUF:''))
      +'</div>';
    if(volHtml) h+=volHtml;
    h+='</div>';

    // Fatura / Duplicatas
    if(fatNum||dupHtml){
      h+='<div class="danfe-section"><h3>Fatura / Duplicatas</h3>';
      if(fatNum){
        h+='<div class="danfe-grid3">'
          +danfeField('Número Fatura',fatNum)
          +danfeField('Valor Original',danfeFmtVal(fatVOrig))
          +danfeField('Valor Desconto',danfeFmtVal(fatVDesc))
          +'</div><div class="danfe-grid3">'
          +danfeField('Valor Líquido',danfeFmtVal(fatVLiq))
          +'</div>';
      }
      if(dupHtml){
        h+='<table class="danfe-table" style="margin-top:10px"><thead><tr><th>Nº Duplicata</th><th>Vencimento</th><th>Valor</th></tr></thead><tbody>'+dupHtml+'</tbody></table>';
      }
      h+='</div>';
    }

    // Info Complementares
    if(infCpl){
      h+='<div class="danfe-section"><h3>Informações Complementares</h3>'
        +'<div class="danfe-info">'+infCpl.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')+'</div></div>';
    }

    body.innerHTML=h;

  }catch(err){
    body.innerHTML='<div class="err-box">⚠️ Erro ao processar XML: '+err.message+'</div>';
  }
}

// ── Init ──────────────────────────────────────────────────────────
preset('e',30);
preset('r',3);
loadStatus();
</script>
</body></html>`;
}

// ════════════════════════════════════════════════════
// API — Setup Odoo Actions (Cancelar Boleto + Cron Extrato)
// ════════════════════════════════════════════════════

router.post('/api/setup-odoo-actions', auth, async (req, res) => {
  try {
    var odooPass = (req.body.odoo_password || '').trim();
    if (!odooPass) return res.json({ sucesso: false, erro: 'Informe a senha do Odoo.' });

    var cfg = config.odoo;
    if (!cfg.url) return res.json({ sucesso: false, erro: 'ODOO_URL nao configurada na middleware.' });

    var c   = odooClient(cfg.url);
    var uid = await odooAuth(c, cfg.db, cfg.user, odooPass);
    var ekw = (m, mt, a, k) => odooKw(c, cfg.db, uid, cfg.password, m, mt, a, k);

    var modelIds = await ekw('ir.model', 'search', [[['model', '=', 'account.move']]]);
    if (!modelIds.length) return res.json({ sucesso: false, erro: 'Modelo account.move nao encontrado.' });
    var modelId = modelIds[0];

    // ── Codigo do Cancelar Boleto ──
    var codigoCancelarBoleto = [
      "import urllib.request, json",
      "from odoo.exceptions import UserError",
      "",
      "nosso_numero = record.x_studio_itau_nosso_numero or ''",
      "",
      "if not nosso_numero:",
      "    raise UserError('Fatura nao possui Nosso Numero. Nao ha boleto para cancelar.')",
      "",
      "url     = 'https://api-odoo-rhzf.onrender.com/api/v1/itau/cancelar'",
      "payload = json.dumps({'nosso_numero': nosso_numero}).encode('utf-8')",
      "req     = urllib.request.Request(url, data=payload, headers={",
      "    'Content-Type': 'application/json',",
      "    'X-Api-Key': 'cnpja-odoo-secret-2024',",
      "}, method='POST')",
      "",
      "try:",
      "    with urllib.request.urlopen(req, timeout=30) as resp:",
      "        resultado = json.loads(resp.read().decode('utf-8'))",
      "    if resultado.get('success'):",
      "        record.x_studio_boleto_cancelado = True",
      "        raise UserError('Boleto %s cancelado com sucesso no Itau!' % nosso_numero)",
      "    else:",
      "        raise UserError('Erro ao cancelar: ' + str(resultado.get('message', 'Erro desconhecido')))",
      "except urllib.error.HTTPError as e:",
      "    body = e.read().decode('utf-8') if e.fp else ''",
      "    raise UserError('Erro HTTP %d ao cancelar boleto: %s' % (e.code, body[:200]))",
      "except UserError:",
      "    raise",
      "except Exception as e:",
      "    raise UserError('Erro ao cancelar boleto: %s' % str(e))",
    ].join('\n');

    // Criar/atualizar Cancelar Boleto
    var existingCancelar = await ekw('ir.actions.server', 'search', [[['name', '=', 'Cancelar Boleto']]]);
    var valsCancelar = {
      name: 'Cancelar Boleto',
      model_id: modelId,
      binding_model_id: modelId,
      binding_view_types: 'form',
      state: 'code',
      code: codigoCancelarBoleto,
    };
    if (existingCancelar.length) {
      await ekw('ir.actions.server', 'write', [existingCancelar, valsCancelar]);
      console.log('[SETUP] Cancelar Boleto atualizada ID=' + existingCancelar[0]);
    } else {
      var idCancelar = await ekw('ir.actions.server', 'create', [valsCancelar]);
      console.log('[SETUP] Cancelar Boleto criada ID=' + idCancelar);
    }

    // ── Codigo do Cron Extrato ──
    var CRON_SECRET = 'extrato-itau-cron-ajl-2024';
    var codigoCronExtrato = [
      "# AJL · Importar Extrato Itau (diario) — v1 14/12/2026 (middleware v1.2.66)",
      "# Importa o extrato de ONTEM (D-1) via middleware e cria o statement no",
      "# diario Banco Itau. Endpoint protegido por secret (env",
      "# ODOO_BANK_STATEMENT_IMPORT_CRON_SECRET no Render = valor do ?secret=).",
      "# Padrao requests — disponivel no contexto de Server Actions do Odoo 19;",
      "# import/urllib sao BLOQUEADOS pelo safe_eval (provado 24/11/2026).",
      "URL_CRON = 'https://api-odoo-rhzf.onrender.com/api/v1/itau/extrato/cron?secret=" + CRON_SECRET + "'",
      "try:",
      "    req = requests.get(URL_CRON, timeout=180)",
      "    r = req.json()",
      "except Exception as e:",
      "    log('Extrato Itau erro HTTP: %s' % str(e)[:300], level='warning')",
      "else:",
      "    if r.get('success'):",
      "        n = r.get('transacoes') or 0",
      "        sid = r.get('statement_id') or ''",
      "        if r.get('ja_importado'):",
      "            log('Extrato Itau: extrato de ontem JA importado (statement %s)' % sid)",
      "        elif n > 0:",
      "            log('Extrato Itau importado: %s transacoes (statement %s)' % (n, sid))",
      "        else:",
      "            log('Extrato Itau: sem transacoes para ontem')",
      "    else:",
      "        log('Extrato Itau falhou: %s' % (r.get('message') or '')[:300], level='warning')",
    ].join('\n');

    // Criar/atualizar Cron
    var cronName = 'Importar Extrato Itau (Diario)';
    var existingCron = await ekw('ir.cron', 'search', [[['name', '=', cronName]]]);
    var modelCronIds = await ekw('ir.model', 'search', [[['model', '=', 'ir.cron']]]);

    var valsCron = {
      name: cronName,
      active: true,
      model_id: modelCronIds[0] || 1,
      state: 'code',
      code: codigoCronExtrato,
      interval_number: 1,
      interval_type: 'days',
      numbercall: -1,
      nextcall: new Date(Date.now() + 24*3600000).toISOString().replace('T',' ').substring(0,19),
      priority: 10,
    };
    if (existingCron.length) {
      await ekw('ir.cron', 'write', [existingCron, valsCron]);
      console.log('[SETUP] Cron Extrato atualizada ID=' + existingCron[0]);
    } else {
      var idCron = await ekw('ir.cron', 'create', [valsCron]);
      console.log('[SETUP] Cron Extrato criada ID=' + idCron);
    }

    res.json({
      sucesso: true,
      msg: 'Acoes criadas com sucesso!',
      acoes: {
        cancelar_boleto: 'OK - ' + (existingCancelar.length ? 'atualizada' : 'criada'),
        cron_extrato: 'OK - ' + (existingCron.length ? 'atualizada' : 'criada') + ' (as 06:00 diario)',
      },
      lembrete_render: 'Adicione ODOO_BANK_STATEMENT_IMPORT_CRON_SECRET=' + CRON_SECRET + ' no Render',
    });

  } catch(e) {
    console.error('[SETUP] Erro:', e.message);
    res.json({ sucesso: false, erro: e.message });
  }
});

module.exports = router;
