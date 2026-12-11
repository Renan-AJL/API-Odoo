// ============================================
// CLIENTE XML-RPC PARA ODOO 19 SAAS v5.0
// ============================================

const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');

class OdooClient {
  constructor() {
    this.baseUrl = config.odoo.url ? config.odoo.url.replace(/\/$/, '') : null;
    this.db = config.odoo.db;
    // FIX 11/12/2026: a config chama-se `user`/`password` — o cliente lia
    // `username`/`apiKey` (undefined) e autenticava nulo (Odoo devolvia
    // "int() argument must be ... not 'NoneType'"). Aliases mantidos por seguranca.
    this.username = config.odoo.username || config.odoo.user || '';
    this.apiKey = config.odoo.apiKey || config.odoo.password || '';
    this.uid = null;
  }

  async authenticate() {
    if (!this.baseUrl) throw new Error('URL do Odoo nao configurada (ODOO_URL)');
    if (!this.db || !this.username || !this.apiKey) {
      throw new Error('Credenciais Odoo incompletas no servico: confira ODOO_URL, ODOO_DB, ODOO_USERNAME e ODOO_API_KEY');
    }
    try {
      var response = await axios.post(this.baseUrl + '/jsonrpc', {
        jsonrpc: '2.0',
        method: 'call',
        params: {
          service: 'common',
          method: 'authenticate',
          args: [this.db, this.username, this.apiKey, {}],
        },
        id: Date.now(),
      });
      if (response.data.error) throw new Error(response.data.error.data?.message || 'Autenticacao Odoo falhou');
      if (!response.data.result) throw new Error('Credenciais Odoo rejeitadas (db/usuario/apiKey) — autenticacao devolveu false');
      this.uid = response.data.result;
      logger.info('Autenticado no Odoo (UID: ' + this.uid + ')');
      return this.uid;
    } catch (error) {
      logger.error('Falha na autenticacao Odoo: ' + error.message);
      throw new Error('Nao foi possivel conectar ao Odoo: ' + error.message);
    }
  }

  async execute(model, method, args, kwargs) {
    if (!this.baseUrl) throw new Error('URL do Odoo nao configurada');
    args = args || [];
    kwargs = kwargs || {};
    if (!this.uid) await this.authenticate(); // FIX: auto-autentica (redeploy/cold start)
    try {
      var response = await axios.post(this.baseUrl + '/jsonrpc', {
        jsonrpc: '2.0',
        method: 'call',
        params: {
          service: 'object',
          method: 'execute_kw',
          args: [this.db, this.uid, this.apiKey, model, method, args, kwargs],
        },
        id: Date.now(),
      });
      if (response.data.error) {
        var errMsg = response.data.error.data?.message || JSON.stringify(response.data.error);
        throw new Error(errMsg);
      }
      return response.data.result;
    } catch (error) {
      logger.error('Odoo ' + model + '.' + method + '() falhou: ' + error.message);
      throw error;
    }
  }
}

let odooClient = null;
function getOdooClient() {
  if (!odooClient) odooClient = new OdooClient();
  return odooClient;
}

module.exports = { OdooClient: OdooClient, getOdooClient: getOdooClient };
