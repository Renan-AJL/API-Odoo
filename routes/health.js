/**
 * routes/health.js - Health Check UNIFICADO
 */
const express = require('express');
const router = express.Router();
const config = require('../config');

router.get('/', async (req, res) => {
  try {
    const { getTokenStatus } = require('../services/itau-auth');
    const tokenStatus = getTokenStatus();
    res.json({
      success: true,
      service: 'odoo-middleware-unified',
      version: '1.2.110-sem-cbs-ibs-producao',
      status: 'healthy',
      timestamp: new Date().toISOString(),
      modules: {
        itau: {
          status: 'loaded',
          token: tokenStatus,
          ambiente: config.itau.clientId ? (config.mockMode ? 'MOCK' : 'producao') : 'nao_configurado',
          odoo_push: config.odoo.enabled ? 'ATIVO' : 'DESATIVADO',
          mTLS: config.createMtlsConfig().hasMtls ? 'SIM' : 'NAO',
        },
        cnpja: {
          status: 'loaded',
          api: config.cnpjaApiBase,
          commercial: config.cnpjaUsingCommercial,
          has_token: !!config.cnpjaApiToken,
          ie_sources: {
            cnpja_comercial: config.cnpjaUsingCommercial,
            consultar_io: !!process.env.CONSULTAR_IO_TOKEN,
            nfe_cadastro: 'disponivel',
          },
        },
        tudoentregue: {
          status: config.isTeConfigured ? 'configurado' : 'nao_configurado',
          base_url: config.tudoentregue.baseUrl,
          app_key: config.tudoentregue.appKey ? '***' + config.tudoentregue.appKey.slice(-4) : 'N/A',
          auto_sync: (config.isTeConfigured && config.odoo.enabled) ? 'ATIVO' : 'DESATIVADO',
        },
        nfe_cbs: {
          // 19/12/2026: modo IBS/CBS vigente na emissão.
          // v1.2.107 (DECISÃO Marcus): NFE_VNF_REFORMA virou OPT-IN — o DEFAULT é o
          // modelo vigente (a forma que a SEFAZ AUTORIZA em 2026; 8 tentativas com o
          // total somado no vNF voltaram cStat 610: 14:01/14:36/14:57/15:01/15:21×3).
          // v1.2.108 (ROLLBACK Marcus — emissão normal pré-CBS): modo ajl2027 só com
          // NFE_CBS_MODO=ajl2027 explícito; default do tpAmb voltou a 1 (produção).
          modo: require('../services/sieg-nfe-xml').resolveCbsParams({}).modo || 'padrao-2026',
          ibscbs_grupos: String(process.env.NFE_TESTE_REFORMA || '').trim() === '1'
            ? 'armado (teste da reforma — XML com IBSCBS/IBSCBSTot/vNFTot + bloco no DANFE)'
            : 'DESLIGADO (v1.2.110 — emissão normal SEM mCBS/IBS no XML e no DANFE: apenas PIS/COFINS, como a NF 75717 deveria ter saído)',
          tpAmb: process.env.SIEG_TP_AMB || '1 (default — produção)',
          vnf_reforma: String(process.env.NFE_VNF_REFORMA || '').toLowerCase() === 'on'
            ? 'on (vNF soma CBS+IBS — só quando a SEFAZ habilitar a fórmula nova)'
            : 'off/default (vNF modelo vigente — forma autorizada em 2026)',
          escape_hatch: 'NFE_CBS_MODO=ajl2027 + SIEG_TP_AMB=2 religam o teste da reforma (CBS 10,50%/IBS 0,05%+0,05%)',
        },
      },
      rate_limit: config.rateLimitPerMinute + ' req/min',
    });
  } catch (err) {
    res.status(500).json({ success: false, status: 'erro', mensagem: err.message });
  }
});

module.exports = router;