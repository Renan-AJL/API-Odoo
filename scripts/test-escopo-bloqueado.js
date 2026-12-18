/**
 * Unit test v1.2.83 — rota /consulta-limite com ESCOPO DE ANÁLISE BLOQUEADO (403)
 * SEM REDE: axios mockado simulando o 403 da CrediPay nos endpoints de ANÁLISE
 * (/v2/credit-limit/request) — o GET /v2/buyers continua funcionando, como em
 * produção. Valida que a rota responde success=true operacional
 * (resultado='nao_cadastrado', escopo_analise_bloqueado=true, mensagem com
 * orientação) em vez de estourar success=false — padrão para todos os CNPJs.
 */
process.env.CREDIX_API_KEY = process.env.CREDIX_API_KEY || 'chave-teste-local';
process.env.MIDDLEWARE_API_KEY = process.env.MIDDLEWARE_API_KEY || 'teste';

const chamadasHttp = [];
let buyerProduction = null; // null = comprador não existe (404 BUYER_NOT_FOUND)
let escopoBloqueado = true; // POST/GET em /v2/credit-limit/request -> 403

function respostaAxios(opts) {
  chamadasHttp.push(opts);
  const url = String(opts.url || '');
  if (url.indexOf('/v2/credit-limit/request') !== -1) {
    if (escopoBloqueado) {
      const e = new Error('Request failed with status code 403');
      e.response = { status: 403, data: { message: 'You cannot consume this service' } };
      return Promise.reject(e);
    }
    return Promise.resolve({ data: { id: 'req-nova-1', status: 'Pending' } });
  }
  // GET /v2/buyers?taxId=...
  if (buyerProduction) {
    return Promise.resolve({ data: { data: [buyerProduction] } });
  }
  const e404 = new Error('Request failed with status code 404');
  e404.response = { status: 404, data: { message: 'Buyer not found', code: 'BUYER_NOT_FOUND_ERROR' } };
  return Promise.reject(e404);
}
const mockAxios = function (opts) { return respostaAxios(opts); };
mockAxios.get = function (url) { return respostaAxios({ method: 'GET', url: url }); };
mockAxios.post = function (url) { return respostaAxios({ method: 'POST', url: url }); };
require.cache[require.resolve('axios')] = { id: 'axios', filename: require.resolve('axios'), loaded: true, exports: mockAxios };

// odoo-api mockado: getOdooClient() -> cliente com execute() (nada gravado quando não há buyer)
let writes = [];
const clienteMock = {
  uid: 2,
  authenticate: async function () { return 2; },
  execute: async function (model, method, args, kwargs) {
    if (model === 'res.partner' && method === 'search_read') {
      // quando há buyer em produção, devolve o parceiro do CNPJ (para o sync gravar)
      if (buyerProduction) return [{ id: 115656, name: 'HW EMPREITEIRA DE OBRAS LTDA',
        x_credix_available_limit: 0, x_credix_approved_limit: 0 }];
      return [];
    }
    if (model === 'res.partner' && method === 'write') { writes.push(args); return true; }
    return null;
  },
};
require.cache[require.resolve('../services/odoo-api')] = { id: 'odoo-api', filename: require.resolve('../services/odoo-api'), loaded: true, exports: { OdooClient: function(){}, getOdooClient: function () { return clienteMock; } } };

// logger silencioso
require.cache[require.resolve('../utils/logger')] = { id: 'logger', filename: require.resolve('../utils/logger'), loaded: true, exports: { info: function(){}, error: function(){}, warn: function(){} } };

function montarApp() {
  delete require.cache[require.resolve('../services/credix')];
  delete require.cache[require.resolve('../routes/credix')];
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/credix', require('../routes/credix'));
  return app.listen(0);
}

let ok = 0, falhas = 0;
function check(nome, cond) {
  if (cond) { ok++; console.log('  OK  ' + nome); }
  else { falhas++; console.log('  FALHOU  ' + nome); }
}

async function postar(porta, body) {
  return new Promise(function (resolve, reject) {
    const payload = JSON.stringify(body);
    const req = require('http').request({ host: '127.0.0.1', port: porta, path: '/credix/consulta-limite', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'teste', 'Content-Length': Buffer.byteLength(payload) } },
      function (res) {
        let buf = '';
        res.on('data', function (c) { buf += c; });
        res.on('end', function () { resolve(JSON.parse(buf)); });
      });
    req.on('error', reject);
    req.write(payload); req.end();
  });
}

(async function () {
  // CENÁRIO 1: buyer inexistente + análise via API bloqueada (403) — Consulta
  const server1 = montarApp();
  const p1 = server1.address().port;
  let r = await postar(p1, { tax_id: '04211209000155', partner_id: 115656 });
  check('1. success=true (não derruba o operador)', r.success === true);
  check("2. resultado='nao_cadastrado'", r.resultado === 'nao_cadastrado');
  check('3. escopo_analise_bloqueado=true', r.escopo_analise_bloqueado === true);
  check('4. status_credipay sinaliza escopo', r.status_credipay === 'escopo_analise_bloqueado');
  check('5. mensagem orienta portal de PRODUÇÃO', /PRODU/.test(String(r.mensagem || '')));
  check('6. mensagem orienta ATUALIZAR CREDOX', /ATUALIZAR CREDOX/i.test(String(r.mensagem || '')));
  check('7. mensagem alerta sobre staging', /staging/i.test(String(r.mensagem || '')));
  check('8. sem request_id (não criou análise)', !r.request_id);
  check('9. nada gravado no Odoo (sem buyer)', writes.length === 0);
  server1.close();

  // CENÁRIO 2: refresh=true com request_id e 403 na consulta da análise
  const server2 = montarApp();
  const p2 = server2.address().port;
  r = await postar(p2, { tax_id: '04211209000155', refresh: true, request_id: 'req-antigo-123' });
  check('10. refresh: success=true operacional', r.success === true);
  check('11. refresh: escopo_analise_bloqueado=true', r.escopo_analise_bloqueado === true);
  server2.close();

  // CENÁRIO 3: buyer JÁ CADASTRADO no portal de produção -> sync normal
  buyerProduction = { id: 'buyer-hw', taxId: '04211209000155', name: 'HW EMPREITEIRA DE OBRAS LTDA',
    creditLimitAmountCents: 100000, availableCreditLimitAmountCents: 100000,
    maxPaymentTermDays: 30, eligible: true, onboarded: true, frozen: false };
  writes = [];
  const server3 = montarApp();
  const p3 = server3.address().port;
  r = await postar(p3, { tax_id: '04211209000155', partner_id: 115656 });
  check('12. escopo livre (buyer existe): success=true', r.success === true);
  check("13. resultado='cadastrado'", r.resultado === 'cadastrado');
  check('14. comprador com limite 1000', r.comprador && r.comprador.limite_aprovado === 1000);
  check('15. limite gravado no parceiro (write)', writes.length === 1);
  server3.close();

  console.log('\n=== RESULTADO: ' + ok + ' OK, ' + falhas + ' FALHAS ===');
  process.exit(falhas ? 1 : 0);
})().catch(function (e) { console.error('ERRO TESTE:', e); process.exit(1); });
