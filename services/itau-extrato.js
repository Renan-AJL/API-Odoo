/**
 * services/itau-extrato.js - Extrato Bancario Itau
 * ==============================================
 * Busca extrato da conta corrente via API Itau e cria account.bank.statement no Odoo
 *
 * Auth: OAuth2 client_credentials + mTLS (credenciais EXCLUSIVAS do extrato)
 *
 * v1.2.67 (15/12/2026) — documentação oficial do portal incorporada:
 *   - API Account Statement v1.36.0: GET /statements/{statementId}, GET /balances,
 *     GET /accounts-receivable (+ sub-recursos de statements) — prefixo/base oficial
 *     ainda pendente (OpenAPI do portal); ITAU_EXTRATO_PATH fixa o path sem redeploy
 *   - Migração de hosts: secure.api.itau -> secure.gateway.api.itau e
 *     api.itau.com.br -> api.gateway.itau.com.br (novos hosts PRIMEIRO)
 *   - Nova cadeia de certificados: ITAU_EXTRATO_CA_PEM / ITAU_CA_PEM no trust do agente
 *   - GET /api/v1/itau/extrato/validar-cadeia reproduz o "Como testar" do portal
 *
 * Config necessaria (env vars):
 *   ITAU_EXTRATO_URL - URL base FIXA (se setada, usa só ela)
 *   ITAU_EXTRATO_PATH - path do produto (se setado, usa só ele)
 *   ITAU_EXTRATO_CONTA - Numero da conta (default: usa ITAU_CONTA)
 *   ITAU_EXTRATO_AGENCIA - Agencia (default: usa ITAU_AGENCIA)
 *   ODOO_BANK_JOURNAL_ID - ID do diario bancario no Odoo
 *   ODOO_BANK_STATEMENT_IMPORT_CRON_SECRET - Segredo para chamada do cron
 */
const axios = require('axios');
const https = require('https');
const config = require('../config');

var EXTRATO_BASE_URL = process.env.ITAU_EXTRATO_URL || '';

// v1.2.67 (15/12/2026) — migracao de hosts conforme portal Itaú for Developers
// ("Atualização de segurança e vencimento de certificados"): secure.api.itau e
// api.itau.com.br migram para secure.gateway.api.itau e api.gateway.itau.com.br.
// NOVOS HOSTS PRIMEIRO; antigos mantidos na transicao (recomendacao do proprio
// portal). Sondagem 15/12: os 4 hosts respondem {"message":"Forbidden"} SEM
// credenciais (resposta generica do gateway) e TLS com cadeia publica (verify=0).
var EXTRATO_URLS = [
  'https://api.gateway.itau.com.br',     // novo gateway do api.itau.com.br
  'https://secure.gateway.api.itau',     // novo gateway do secure.api.itau
  'https://api.itau.com.br',             // legado — manter na transicao
  'https://secure.api.itau',             // legado — manter na transicao
];

if (!EXTRATO_BASE_URL) {
  EXTRATO_BASE_URL = EXTRATO_URLS[0];
}

// v1.2.67 — paths candidatos por host. A documentacao oficial (API Account
// Statement v1.36.0) lista GET /statements/{statementId} e GET /balances; o
// prefixo de produto/base URL oficial ainda falta (OpenAPI a baixar no portal).
// ITAU_EXTRATO_PATH fixa o caminho sem redeploy quando o path oficial for
// confirmado pelo Itaú (ex.: /account-statement/v1/statements).
function extratoPaths() {
  var p = process.env.ITAU_EXTRATO_PATH;
  if (p) return [p];
  return [
    '/corporativo/v2/conta_corrente/extrato',   // legado corporativo
    '/account-statement/v1/statements',         // estilo Account Statement v1.36.0
  ];
}

// Token cache para extrato (credenciais EXCLUSIVAS do extrato)
var _extratoTokenCache = { accessToken: null, expiresAt: 0 };

// v1.2.64 — certificado mTLS EXCLUSIVO do extrato (ITAU_EXTRATO_CERT_*).
// NAO usa o ITAU_CERT_* global: o boleto autentica SEM certificado e um
// certificado global (emitido para o client_id do extrato) invalidaria o
// OAuth do client_id do boleto no sts.itau.com.br. Fallback no global so
// se ninguem configurou o exclusivo (retrocompatibilidade).
function extratoMtls() {
  var cert = process.env.ITAU_EXTRATO_CERT_CRT || config.mtls.cert || '';
  var key = process.env.ITAU_EXTRATO_CERT_KEY || config.mtls.key || '';
  if (cert && key) return { cert: cert, key: key, hasMtls: true };
  return { cert: null, key: null, hasMtls: false };
}

// v1.2.67 — agente mTLS com suporte à NOVA CADEIA de certificados (migracao de
// CA do portal): ITAU_EXTRATO_CA_PEM ou ITAU_CA_PEM adiciona Root CA +
// intermediario ao trust do agente (formato: PEMs concatenados na env).
// Alternativa global no Render: NODE_EXTRA_CA_CERTS. Hoje (15/12/2026) os hosts
// ainda servem cadeia publicamente confiavel — o suporte abaixo cobre a transicao.
function extratoAgent() {
  var mtls = extratoMtls();
  var opts = {};
  if (mtls.hasMtls) { opts.cert = mtls.cert; opts.key = mtls.key; }
  var caPem = process.env.ITAU_EXTRATO_CA_PEM || process.env.ITAU_CA_PEM || '';
  if (caPem) {
    var blocos = caPem.split(/(?=-----BEGIN )/).filter(function (s) { return s.trim(); });
    if (blocos.length) opts.ca = blocos;
  }
  return new https.Agent(opts);
}

async function getExtratoToken() {
  var now = Date.now();
  if (_extratoTokenCache.accessToken && now < _extratoTokenCache.expiresAt) {
    return _extratoTokenCache.accessToken;
  }

  // Tenta usar o token do SISPAG (mesma autenticacao)
  try {
    var sispag = require('./itau-sispag');
    var status = sispag.getTokenStatus();
    if (status.isValid) {
      return sispag._getAccessToken ? sispag._getAccessToken() : null;
    }
  } catch (e) { /* ignora */ }

  // Obtem token proprio via OAuth2
  var clientId = process.env.ITAU_EXTRATO_CLIENT_ID || config.sispag.clientId || config.itau.clientId;
  var clientSecret = process.env.ITAU_EXTRATO_CLIENT_SECRET || config.sispag.clientSecret || config.itau.clientSecret;
  var tokenUrl = process.env.ITAU_EXTRATO_TOKEN_URL || config.itau.tokenUrl;

  if (!clientId || !clientSecret) {
    throw new Error('Credenciais Itau nao configuradas para extrato bancario');
  }

  var httpsAgent = extratoAgent();

  var params = new URLSearchParams();
  params.append('grant_type', 'client_credentials');
  params.append('client_id', clientId);
  params.append('client_secret', clientSecret);

  var response = await axios.post(tokenUrl, params.toString(), {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-itau-flowID': '1',
      'x-itau-correlationID': String(Date.now()),
    },
    httpsAgent,
    timeout: 30000,
  });

  _extratoTokenCache.accessToken = response.data.access_token;
  _extratoTokenCache.expiresAt = now + ((response.data.expires_in || 1800) * 1000) - 300000;
  return _extratoTokenCache.accessToken;
}

/**
 * Busca extrato bancario do Itau
 * @param {Object} opts
 * @param {string} opts.dataInicial - YYYY-MM-DD
 * @param {string} opts.dataFinal - YYYY-MM-DD
 * @returns {Array} Lista de transacoes
 */
async function buscarExtrato(opts) {
  var accessToken = await getExtratoToken();
  var clientId = process.env.ITAU_EXTRATO_CLIENT_ID || config.sispag.clientId || config.itau.clientId;
  var httpsAgent = extratoAgent();

  var conta = (process.env.ITAU_EXTRATO_CONTA || config.banco.conta).replace(/-/g, '');
  var agencia = process.env.ITAU_EXTRATO_AGENCIA || config.banco.agencia;

  // Formato Itau: DDMMAAAA
  function toItauDate(isoDate) {
    var d = isoDate.split('-');
    return d[2] + d[1] + d[0];
  }

  var di = toItauDate(opts.dataInicial);
  var df = toItauDate(opts.dataFinal);

  console.log('[EXTRATO] Buscando extrato: agencia=' + agencia + ' conta=' + conta + ' de ' + opts.dataInicial + ' ate ' + opts.dataFinal);

  var headers = {
    'Authorization': 'Bearer ' + accessToken,
    'Accept': 'application/json',
    'x-itau-apikey': clientId,
    'x-itau-flowID': '1',
    'x-itau-correlationID': String(Date.now()),
  };

  var params = {
    data_inicio: di,
    data_fim: df,
    agencia: agencia,
    conta: conta,
  };

  // v1.2.67 — matriz de candidatos host x path. 401 encerra (problema de token
  // global); 403/404/rede continuam para o proximo host — o 403 do gateway pode
  // ser especifico de host/path e os hosts legados estao com migracao de endereco
  // publicada no portal.
  var paths = extratoPaths();
  var candidates = [];
  if (process.env.ITAU_EXTRATO_URL) {
    for (var pi = 0; pi < paths.length; pi++) candidates.push(EXTRATO_BASE_URL + paths[pi]);
  } else {
    for (var ui = 0; ui < EXTRATO_URLS.length; ui++) {
      for (var pj = 0; pj < paths.length; pj++) {
        candidates.push(EXTRATO_URLS[ui] + paths[pj]);
      }
    }
  }

  console.log('[EXTRATO] params:', JSON.stringify(params), '| candidatos:', candidates.length);

  var response = null;
  var lastError = null;
  var tentativas = [];

  for (var c = 0; c < candidates.length; c++) {
    var tryUrl = candidates[c];
    try {
      console.log('[EXTRATO] Tentando URL:', tryUrl);
      response = await axios.get(tryUrl, { headers, httpsAgent, timeout: 30000, params });
      tentativas.push({ url: tryUrl, status: 200 });
      break; // Success
    } catch (tryErr) {
      lastError = tryErr;
      var status = tryErr.response ? tryErr.response.status : 0;
      tentativas.push({ url: tryUrl, status: status, msg: tryErr.message });
      console.warn('[EXTRATO] URL ' + tryUrl + ' falhou: HTTP ' + status + ' - ' + tryErr.message);
      if (status === 401) {
        break; // token rejeitado em qualquer host — nao varre o resto
      }
      // 403/404/rede: tenta o proximo host/path
    }
  }

  if (!response) {
    var errStatus = lastError && lastError.response ? lastError.response.status : 0;
    var errMsg = lastError ? lastError.message : 'Unknown error';
    if (errStatus === 404) {
      console.warn('[EXTRATO] 404 em todos os candidatos. Path oficial do produto pode ser outro — confirme o OpenAPI do portal e fixe com ITAU_EXTRATO_PATH.');
    }
    if (errStatus === 403) {
      console.warn('[EXTRATO] 403 Forbidden do gateway (resposta generica do Itau — sem detalhe de auth). Conferir com implantacaotecnica@itau-unibanco.com.br: (1) base URL/path oficial do Account Statement, (2) vinculo da agencia/conta ao client_id no API Manager, (3) probe: GET /api/v1/itau/extrato/validar-cadeia.');
    }
    throw new Error('Extrato Itau falhou em todos os candidatos: HTTP ' + errStatus + ' - ' + errMsg + ' | tentativas=' + JSON.stringify(tentativas));
  }

  var data = response.data;

  console.log('[EXTRATO] Resposta recebida: ' + JSON.stringify(data).substring(0, 1000));

  // Check for empty/invalid response
  if (!data || (typeof data === 'object' && Object.keys(data).length === 0)) {
    console.warn('[EXTRATO] Resposta vazia do Itau - possivel problema de autorizacao ou periodo sem movimentacao');
  }

  // Normaliza transacoes (formato pode variar)
  var transacoes = [];
  if (Array.isArray(data)) {
    transacoes = data;
  } else if (data && Array.isArray(data.lancamentos)) {
    transacoes = data.lancamentos;
  } else if (data && Array.isArray(data.transacoes)) {
    transacoes = data.transacoes;
  } else if (data && Array.isArray(data.extrato)) {
    transacoes = data.extrato;
  } else if (data && data.Result && Array.isArray(data.Result)) {
    transacoes = data.Result;
  }

  console.log('[EXTRATO] ' + transacoes.length + ' transacoes encontradas');
  return transacoes;
}

/**
 * Normaliza uma transacao do Itau para o formato do Odoo
 * Formatos possiveis do Itau: muito variados
 */
function normalizarTransacao(t) {
  // Tenta varios campos possiveis do Itau
  var data = t.data_lancamento || t.data || t.date || t.DataLancamento || '';
  if (data && data.length === 8) {
    // Formato DDMMAAAA -> YYYY-MM-DD
    data = data.substring(4, 8) + '-' + data.substring(2, 4) + '-' + data.substring(0, 2);
  } else if (data && data.length === 10 && data.includes('/')) {
    // Formato DD/MM/AAAA -> YYYY-MM-DD
    var p = data.split('/');
    data = p[2] + '-' + p[1].padStart(2, '0') + '-' + p[0].padStart(2, '0');
  }

  var valor = t.valor || t.valor_lancamento || t.amount || t.Valor || t.ValorLancamento || 0;
  if (typeof valor === 'string') {
    valor = parseFloat(valor.replace(',', '.')) || 0;
  }
  // Negativo = saida (pagamento), positivo = entrada (recebimento)
  var tipo = t.tipo_lancamento || t.tipo || t.type || t.TipoLancamento || '';
  var isSaida = tipo.toUpperCase().indexOf('D') >= 0 || tipo.toUpperCase().indexOf('DEB') >= 0 || valor < 0;
  valor = Math.abs(valor);

  var historico = t.historico || t.descricao || t.description || t.Historico || t.Descricao || '';
  var documento = t.numero_documento || t.documento || t.document_number || t.NumeroDocumento || '';

  return {
    date: data,
    name: historico.substring(0, 200),
    amount: isSaida ? -valor : valor,
    ref: documento || '',
    raw: t,
  };
}

/**
 * Busca e normaliza extrato para o Odoo
 */
async function buscarExtratoNormalizado(dataInicial, dataFinal) {
  var transacoes = await buscarExtrato({ dataInicial, dataFinal });
  return transacoes.map(normalizarTransacao).filter(function(t) {
    return t.date && t.amount !== 0;
  });
}

// v1.2.67 (15/12/2026) — validacao oficial do portal ("Como testar"):
// token OAuth2 + GET /sandbox/ca-validation nos 4 hosts com mTLS + x-itau-apikey,
// e probe GET /account-statement/v1/balances nos hosts gateway (endpoint da
// v1.36.0 sem path-param). Diagnostica se o 403 nasce de host/cadeia/credencial.
async function validarCadeia() {
  var resultado = { success: true, data_hora: new Date().toISOString(), token: null, hosts: [], balances: [] };
  var clientId = process.env.ITAU_EXTRATO_CLIENT_ID || config.sispag.clientId || config.itau.clientId || '';
  var token;
  try {
    token = await getExtratoToken();
    resultado.token = { ok: true, caracteres: (token || '').length };
  } catch (e) {
    resultado.token = { ok: false, erro: String(e.message || e) };
    return resultado;
  }

  var hosts = ['api.gateway.itau.com.br', 'secure.gateway.api.itau', 'api.itau.com.br', 'secure.api.itau'];
  for (var i = 0; i < hosts.length; i++) {
    var h = hosts[i];
    var item = { host: h, ca_validation: null };
    try {
      var r1 = await axios.get('https://' + h + '/sandbox/ca-validation', {
        headers: {
          'Authorization': 'Bearer ' + token,
          'x-itau-apikey': clientId,
          'x-itau-flowID': '1',
          'x-itau-correlationID': String(Date.now()),
        },
        httpsAgent: extratoAgent(),
        timeout: 25000,
      });
      item.ca_validation = { status: r1.status, body: JSON.stringify(r1.data).substring(0, 200) };
    } catch (e1) {
      item.ca_validation = {
        status: e1.response ? e1.response.status : 0,
        erro: String(e1.message || e1).substring(0, 160),
        body: e1.response ? JSON.stringify(e1.response.data).substring(0, 160) : null,
      };
    }
    resultado.hosts.push(item);
  }

  var gatewayHosts = hosts.slice(0, 2);
  for (var j = 0; j < gatewayHosts.length; j++) {
    var hg = gatewayHosts[j];
    var ib = { host: hg, path: '/account-statement/v1/balances', status: null, body: null, erro: null };
    try {
      var r2 = await axios.get('https://' + hg + '/account-statement/v1/balances', {
        headers: {
          'Authorization': 'Bearer ' + token,
          'x-itau-apikey': clientId,
          'x-itau-flowID': '1',
          'x-itau-correlationID': String(Date.now()),
        },
        httpsAgent: extratoAgent(),
        timeout: 25000,
      });
      ib.status = r2.status;
      ib.body = JSON.stringify(r2.data).substring(0, 300);
    } catch (e2) {
      ib.status = e2.response ? e2.response.status : 0;
      ib.erro = String(e2.message || e2).substring(0, 160);
      ib.body = e2.response ? JSON.stringify(e2.response.data).substring(0, 200) : null;
    }
    resultado.balances.push(ib);
  }
  return resultado;
}

module.exports = { buscarExtrato, buscarExtratoNormalizado, normalizarTransacao, getExtratoToken, extratoMtls, extratoAgent, validarCadeia };
