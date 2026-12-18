/**
 * server.js - Middleware Unificado Odoo v1.0.0
 * ================================================
 * Combina Itau (Boleto/PIX) + CNP Ja em um unico servidor.
 * Uma API Key para tudo. Uma mensalidade no Render.
 *
 * Rotas:
 *   GET  /                          - Info do servico
 *   GET  /api/v1/health             - Health check unificado
 *
 *   CNP Ja:
 *   GET  /api/v1/cnpj/consultar/:cnpj
 *   POST /api/v1/cnpj/consultar
 *   GET  /api/v1/cnpj/regras-imposto
 *
 *   Itau:
 *   POST /api/v1/itau/pagar         - Emitir boletos + PDF + push Odoo
 *   POST /api/v1/itau/gerar         - Simplificado (Odoo Server Actions)
 *   POST /api/v1/itau/regen         - Regenerar PDF de campos Odoo
 *   GET  /api/v1/itau/boletos/pdf/:txid
 *   GET  /api/v1/itau/boletos/pdf/nn/:nosso_numero
 *   POST /api/v1/itau/boletos/pdf
 *   POST /api/v1/itau/boletos/regen
 *   POST /api/v1/itau/webhook/pix-confirmacao
 *   POST /api/v1/itau/webhook/bolecode-confirmacao
 *   GET  /api/v1/itau/token/status
 *   POST /api/v1/itau/token/gerar
 * ================================================
 */
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const config = require('./config');

const app = express();
app.set('trust proxy', 1);

// --- Security ---
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT'],
  allowedHeaders: ['Content-Type', 'X-API-Key', 'Authorization', 'AppKey', 'RequesterKey'],
}));

// --- Rate Limiting ---
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: config.rateLimitPerMinute,
  message: { success: false, error: 'Muitas requisicoes. Aguarde e tente novamente.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', limiter);

// --- Parsing ---
// Webhook CrediPay (Svix assina o body BRUTO) precisa ser montado ANTES do express.json
const credixWebhookRoutes = require('./routes/credix-webhook');
app.use('/api/v1/credix/webhook', express.raw({ type: '*/*', limit: '1mb' }), credixWebhookRoutes);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// --- Logging ---
if (config.nodeEnv !== 'test') {
  app.use(morgan('combined'));
}

// --- Routes ---
const adminRoutes  = require('./routes/admin');
const healthRoutes = require('./routes/health');
const cnpjRoutes = require('./routes/cnpj');
const itauApiRoutes = require('./routes/itau-api');
const itauBoletosRoutes = require('./routes/itau-boletos');
const itauWebhookRoutes = require('./routes/itau-webhook');
const itauTokenRoutes = require('./routes/itau-token');
const teDeliveryRoutes = require('./routes/delivery');
const teWebhookRoutes = require('./routes/webhook-te');
const itauPagamentosRoutes = require('./routes/itau-pagamentos');
const siegRoutes = require('./routes/sieg');
const nfeCertRoutes = require('./routes/nfe-cert');
const consultflexRoutes = require('./routes/consultflex');
const cepRoutes         = require('./routes/cep');
const itauStatusRoutes  = require('./routes/itau-status');
const odooAdminRoutes   = require('./routes/odoo-admin');
const fabricacaoRoutes  = require('./routes/fabricacao');

app.use('/admin', adminRoutes);
app.get('/', (req, res) => res.redirect('/admin'));
// AJL 04/11/2026: JSON de versao acessivel (o GET / redireciona ao painel e a
// rota JSON da raiz era codigo morto — travava a conferencia de deploy).
app.get('/version', (req, res) => {
  res.json({ service: 'Odoo Middleware Unificado', version: '1.2.88-credix-cst51-parcial51-diferimento-nfe-operacional', status: 'online' });
});
app.use('/api/v1/health', healthRoutes);
app.use('/api/v1/cnpj', cnpjRoutes);
app.use('/api/v1/itau', itauApiRoutes);
app.use('/api/v1/itau/boletos', itauBoletosRoutes);
app.use('/api/v1/itau/webhook', itauWebhookRoutes);
app.use('/api/v1/itau/token', itauTokenRoutes);
app.use('/api/v1/te/webhook', teWebhookRoutes);
app.use('/api/v1/te', teDeliveryRoutes);
app.use('/api/v1/itau', itauPagamentosRoutes);
app.use('/api/v1/sieg', siegRoutes);
app.use('/api/v1/nfe', nfeCertRoutes);
app.use('/api/v1/consultflex', consultflexRoutes);
app.use('/api/v1/cep', cepRoutes);
app.use('/api/v1/itau/status', itauStatusRoutes);
app.use('/api/v1/admin', odooAdminRoutes);
// AJL 24/11/2026: botao "Trazer .pdf" do Odoo (entrada de NF) — webhook do Odoo
// busca a NF no cofre SIEG pelo Numero do documento, gera DANFE e anexa no chatter
const nfEntradaRoutes = require('./routes/nf-entrada');
app.use('/api/v1/nf-entrada', nfEntradaRoutes);
app.use('/api/v1/fabricacao', fabricacaoRoutes);
// AJL 11/12/2026: boletos CrediPay (faturas com forma Credix) — Emitir/Cancelar/Status
const credixRoutes = require('./routes/credix');
app.use('/api/v1/credix', credixRoutes);
app.use('/callback/sieg', siegRoutes);

// --- Root ---
app.get('/', (req, res) => {
  res.json({
    service: 'Odoo Middleware Unificado',
    version: '1.2.88-credix-cst51-parcial51-diferimento-nfe-operacional',
    empresa: config.empresa.nome,
    status: 'online',
    odoo_push: config.odoo.enabled ? 'ATIVO' : 'DESATIVADO',
    modules: {
      itau: {
        status: config.itau.clientId ? 'configurado' : 'nao_configurado',
        ambiente: config.mockMode ? 'MOCK' : (process.env.AMBIENTE || 'producao'),
        mTLS: config.createMtlsConfig().hasMtls ? 'SIM' : 'NAO',
      },
      cnpja: {
        status: 'configurado',
        api: config.cnpjaApiBase,
        commercial: config.cnpjaUsingCommercial,
      },
      tudoentregue: {
        status: config.isTeConfigured ? 'configurado' : 'nao_configurado',
        baseUrl: config.tudoentregue.baseUrl,
      },
    },
    endpoints: {
      health: 'GET /api/v1/health',
      cnpj_consultar: 'GET /api/v1/cnpj/consultar/:cnpj',
      itau_pagar: 'POST /api/v1/itau/pagar',
      itau_gerar: 'POST /api/v1/itau/gerar',
      itau_pdf_txid: 'GET /api/v1/itau/boletos/pdf/:txid',
      itau_webhook_pix: 'POST /api/v1/itau/webhook/pix-confirmacao',
      te_send: 'POST /api/v1/te/send',
      te_send_invoice: 'POST /api/v1/te/send-invoice',
      te_webhook: 'POST /api/v1/te/webhook/tudoentregue',
      te_delivery_status: 'POST /api/v1/te/delivery-status',
      pix_pagar: 'POST /api/v1/itau/pix-pagar',
      pix_pagar_consultar: 'GET /api/v1/itau/pix-pagar/consultar/:id',
      pix_pagar_listar: 'GET /api/v1/itau/pix-pagar/consultar',
      consultflex_consultar: 'POST /api/v1/consultflex/consultar',
      consultflex_consultar_odoo: 'POST /api/v1/consultflex/consultar-odoo/:saleOrderId',
      cep_consultar: 'POST /api/v1/cep/cep',
      cep_consultar_odoo: 'POST /api/v1/cep/consultar-odoo/:partnerId',
      cep_odoo_webhook: 'POST /api/v1/cep/odoo-webhook',
      cep_fontes: 'GET /api/v1/cep/fontes',
      itau_status_invoice: 'GET /api/v1/itau/status/invoice/:invoiceId',
      itau_status_poll_pix: 'POST /api/v1/itau/status/poll-pix',
      itau_status_poll_boletos: 'POST /api/v1/itau/status/poll-boletos',
      itau_status_poll_all: 'POST /api/v1/itau/status/poll-all',
      itau_status_consultar_pix: 'POST /api/v1/itau/status/consultar-pix/:txid',
      itau_status_consultar_boleto: 'POST /api/v1/itau/status/consultar-boleto/:nossoNumero',
      itau_status_importar_extrato: 'POST /api/v1/itau/status/importar-extrato',
      itau_status_diario: 'GET /api/v1/itau/status/diario',
      itau_status_pendentes: 'GET /api/v1/itau/status/pendentes',
      itau_status_odoo_test: 'GET /api/v1/itau/status/odoo-test',
    },
    auth: 'Envie header X-API-Key para autenticacao.',
  });
});

// --- Error Handlers ---
app.use((req, res) => {
  res.status(404).json({ erro: 'Rota nao encontrada', path: req.path });
});
app.use((err, req, res, next) => {
  console.error('[SERVER] Erro nao tratado:', err);
  res.status(500).json({ erro: 'Erro interno do servidor' });
});

// --- Start ---
const PORT = config.port;
const logger = require('./utils/logger');

// ============================================================
// CONSULTFLEX AUTO-POLLING: checa consultas pendentes a cada 15s
// ============================================================
var CF_POLL_INTERVAL_MS = parseInt(process.env.CF_POLL_INTERVAL_MS, 10) || 15000;
var cfPollTimer = null;

function startCfPolling() {
  if (!config.odoo.enabled || !config.consultflex.apiKey) {
    console.log('  [CF-POLL] DESATIVADO (Odoo ou ConsultFlex nao configurados)');
    return;
  }
  console.log('  [CF-POLL] ATIVO - intervalo: ' + (CF_POLL_INTERVAL_MS / 1000) + 's');
  setTimeout(function() {
    runCfPoll();
    cfPollTimer = setInterval(runCfPoll, CF_POLL_INTERVAL_MS);
  }, 12000); // Start after 12s (offset from SIEG polling)
}

function runCfPoll() {
  var cfPoll = require('./services/consultflex-poll');
  cfPoll.processPendingConsultations().then(function(result) {
    if (result.processed > 0) {
      console.log('  [CF-POLL] ' + result.processed + ' consulta(s) processada(s), ' + (result.sucesso || 0) + ' concluida(s)');
    }
  }).catch(function(err) {
    console.error('  [CF-POLL] Erro:', err.message);
  });
}

// ============================================================
// SIEG AUTO-POLLING: checa faturas pendentes a cada 15s
// (AJL 22/10/2026: reduzido de 30s p/ 15s — encurta a espera ate o proximo
// tick quando o disparo imediato por webhook nao acontecer. O mutex em
// sieg-odoo-emit.js impede sobreposicao de ciclos.)
const SIEG_POLL_INTERVAL_MS = parseInt(process.env.SIEG_POLL_INTERVAL_MS, 10) || 15000;
var siegPollTimer = null;

function startSiegPolling() {
  if (!config.odoo.enabled || !config.sieg.clientId || !config.sieg.apiKey) {
    console.log('  [SIEG-POLL] DESATIVADO (Odoo ou SIEG nao configurados)');
    return;
  }
  console.log('  [SIEG-POLL] ATIVO - intervalo: ' + (SIEG_POLL_INTERVAL_MS / 1000) + 's');
  // Rodar primeira vez apos 10s (dar tempo do server subir)
  setTimeout(function() {
    runSiegPoll();
    siegPollTimer = setInterval(runSiegPoll, SIEG_POLL_INTERVAL_MS);
  }, 10000);
}

function runSiegPoll() {
  var emit = require('./services/sieg-odoo-emit');
  // Emissoes pendentes
  emit.processPendingEmissions().then(function(result) {
    if (result.processed > 0) {
      console.log('  [SIEG-POLL] ' + result.processed + ' fatura(s) processada(s), ' + (result.sucesso || 0) + ' autorizada(s)');
    }
  }).catch(function(err) {
    console.error('  [SIEG-POLL] Erro emissao:', err.message);
  });
  // Cancelamentos pendentes
  emit.processPendingCancellations().then(function(result) {
    if (result.processed > 0) {
      console.log('  [SIEG-POLL] ' + result.processed + ' cancelamento(s) processado(s), ' + (result.sucesso || 0) + ' cancelada(s)');
    }
  }).catch(function(err) {
    console.error('  [SIEG-POLL] Erro cancelamento:', err.message);
  });
  // AJL 04/11/2026 — Transferência FLN: fecha as NFs importadas na SIEG
  // (assina/autoriza lá; aqui consulta o cofre e grava chave/protocolo/status)
  if (emit.verificarTransferenciasSieg) {
    emit.verificarTransferenciasSieg().then(function(result) {
      if (result && result.processed > 0) {
        console.log('  [SIEG-POLL] [TRANSF-FLN] ' + result.processed + ' transferencia(s) fechada(s)');
      }
    }).catch(function(err) {
      console.error('  [SIEG-POLL] Erro transferencia FLN:', err.message);
    });
  }
}

// ============================================================
// ITAU PAYMENT POLLING: checa status PIX/Boleto a cada 60s
// ============================================================
var ITAU_PAY_POLL_MS = parseInt(process.env.ITAU_PAY_POLL_MS, 10) || 60000;
var itauPayPollTimer = null;

function startItauPayPolling() {
  if (!config.odoo.enabled || !config.itau.clientId) {
    console.log('  [ITAU-PAY-POLL] DESATIVADO (Odoo ou Itau nao configurados)');
    return;
  }
  console.log('  [ITAU-PAY-POLL] ATIVO - intervalo: ' + (ITAU_PAY_POLL_MS / 1000) + 's');
  setTimeout(function() {
    runItauPayPoll();
    itauPayPollTimer = setInterval(runItauPayPoll, ITAU_PAY_POLL_MS);
  }, 15000); // Start after 15s
}

function runItauPayPoll() {
  var payPoll = require('./services/itau-payment-poll');
  // PIX pendentes
  payPoll.processPendingPix().then(function(result) {
    if (result.processed > 0) {
      console.log('  [ITAU-PAY-POLL] PIX: ' + result.processed + ' consultado(s), ' + result.paid + ' pago(s)');
    }
  }).catch(function(err) {
    console.error('  [ITAU-PAY-POLL] Erro PIX:', err.message);
  });
  // Boletos pendentes
  payPoll.processPendingBoletos().then(function(result) {
    if (result.processed > 0) {
      console.log('  [ITAU-PAY-POLL] Boleto: ' + result.processed + ' consultado(s), ' + result.paid + ' pago(s)');
    }
  }).catch(function(err) {
    console.error('  [ITAU-PAY-POLL] Erro Boleto:', err.message);
  });
}

// ============================================================
// TE SITUATION POLLING: sincroniza a situação da entrega TudoEntregue
// (x_studio_te_situation) para o Odoo — independente do webhook do TE.
// AJL 24/11/2026: o webhook do TE não está configurado no painel deles e o
// mapper antigo gravava campos inexistentes; com este polling o "Status da
// fabricação" acompanha a entrega real. Desativa com TE_SITUATION_POLL_MS=0.
// ============================================================
var TE_SITUATION_POLL_MS = parseInt(process.env.TE_SITUATION_POLL_MS, 10) || 300000; // default: 5 min
var teSituationPollTimer = null;

function startTeSituationPolling() {
  if (TE_SITUATION_POLL_MS <= 0) {
    console.log('  [TE-POLL] DESATIVADO (TE_SITUATION_POLL_MS=0)');
    return;
  }
  if (!config.odoo.enabled || !config.odoo.url || !config.isTeConfigured) {
    console.log('  [TE-POLL] DESATIVADO (Odoo ou TudoEntregue nao configurados)');
    return;
  }
  console.log('  [TE-POLL] ATIVO - intervalo: ' + (TE_SITUATION_POLL_MS / 1000) + 's');
  setTimeout(function() {
    runTeSituationPoll();
    teSituationPollTimer = setInterval(runTeSituationPoll, TE_SITUATION_POLL_MS);
  }, 25000); // Start after 25s (offset dos outros pollings)
}

function runTeSituationPoll() {
  var tePoll = require('./services/te-situation-poll');
  tePoll.runTeSituationPoll().then(function(result) {
    if (result.atualizados > 0 || result.erros > 0) {
      console.log('  [TE-POLL] ' + result.processados + ' entrega(s) checada(s), ' +
        result.atualizados + ' atualizada(s)' + (result.erros ? ', ' + result.erros + ' erro(s)' : ''));
    }
  }).catch(function(err) {
    console.error('  [TE-POLL] Erro:', err.message);
  });
}

// ============================================================
// ITAU EXTRATO AUTO-IMPORT: importa extrato bancario 1x/dia
// ============================================================
var ITAU_EXTRATO_IMPORT_MS = parseInt(process.env.ITAU_EXTRATO_IMPORT_MS, 10) || 1800000; // default: 30 min
var itauExtratoTimer = null;
var lastExtratoDate = null;

function startItauExtratoImport() {
  if (!config.odoo.enabled || !config.itau.clientId) {
    console.log('  [ITAU-EXTRATO] DESATIVADO (Odoo ou Itau nao configurados)');
    return;
  }
  console.log('  [ITAU-EXTRATO] ATIVO - intervalo: ' + (ITAU_EXTRATO_IMPORT_MS / 1000) + 's');
  // Primeira importacao apos 20s
  setTimeout(function() {
    runItauExtratoImport();
    itauExtratoTimer = setInterval(runItauExtratoImport, ITAU_EXTRATO_IMPORT_MS);
  }, 20000);
}

function runItauExtratoImport() {
  // Importar extrato do dia anterior (onde ja estao todas as transacoes consolidadas)
  var yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  var dateStr = yesterday.toISOString().substring(0, 10); // YYYY-MM-DD

  // Evitar importar o mesmo dia mais de uma vez (a menos que seja forçado)
  var today = new Date().toISOString().substring(0, 10);
  if (lastExtratoDate === dateStr && ITAU_EXTRATO_IMPORT_MS >= 3600000) {
    return; // Ja importou este dia e o intervalo é >= 1h, pula
  }

  var extrato = require('./services/itau-extrato');
  var bankStmt = require('./services/odoo-bank-statement');
  var payPoll = require('./services/itau-payment-poll');

  console.log('  [ITAU-EXTRATO] Importando extrato de ' + dateStr + '...');

  extrato.buscarExtratoNormalizado(dateStr, dateStr).then(function(transacoes) {
    if (!transacoes || transacoes.length === 0) {
      console.log('  [ITAU-EXTRATO] Nenhuma transacao encontrada para ' + dateStr);
      return;
    }

    console.log('  [ITAU-EXTRATO] ' + transacoes.length + ' transacoes encontradas');

    // Verificar se ja existe extrato para este dia
    return bankStmt.findBankJournal().then(function(journal) {
      return bankStmt.findExistingStatement(journal.id, dateStr).then(function(existing) {
        if (existing && existing.length > 0) {
          console.log('  [ITAU-EXTRATO] Extrato ja existe para ' + dateStr + ' (id=' + existing[0] + '), pulando criacao');
          // Ainda assim tentar reconciliar pagamentos
          return payPoll.reconcileStatementPayments(transacoes).then(function(recResult) {
            if (recResult.invoices_paid > 0) {
              console.log('  [ITAU-EXTRATO] ' + recResult.invoices_paid + ' fatura(s) confirmada(s) via extrato');
            }
          });
        }

        // Criar extrato no Odoo
        return bankStmt.criarExtrato(dateStr, transacoes).then(function(result) {
          console.log('  [ITAU-EXTRATO] Extrato criado: id=' + result.statementId + ', ' + result.linesCreated + ' linhas, saldo R$ ' + result.balance.toFixed(2));
          lastExtratoDate = dateStr;

          // Reconciliar pagamentos com invoices pendentes
          return payPoll.reconcileStatementPayments(transacoes).then(function(recResult) {
            if (recResult.invoices_paid > 0) {
              console.log('  [ITAU-EXTRATO] ' + recResult.invoices_paid + ' fatura(s) confirmada(s) via extrato');
            }
          });
        });
      });
    });
  }).catch(function(err) {
    console.error('  [ITAU-EXTRATO] Erro:', err.message);
  });
}

app.listen(PORT, () => {
  const mtls = config.createMtlsConfig();
  console.log('');
  console.log('===========================================================');
  console.log('  Middleware Unificado Odoo v1.1.0');
  console.log('  Itau + CNP Ja + TudoEntregue');
  console.log('===========================================================');
  console.log('  Porta:', PORT);
  console.log('  Ambiente:', config.nodeEnv);
  console.log('  Auth: MIDDLEWARE_API_KEY configurada');
  console.log('  ---');
  console.log('  [ITAU]');
  console.log('  Client ID: ***' + (config.itau.clientId ? config.itau.clientId.substring(config.itau.clientId.length - 4) : 'N/A'));
  console.log('  mTLS:', mtls.hasMtls ? 'SIM' : 'NAO');
  console.log('  PIX Chave:', config.itau.pixChave || 'NAO');
  console.log('  Agencia:', config.banco.agencia, '| Conta:', config.banco.conta);
  console.log('  Mock Mode:', config.mockMode);
  console.log('  Odoo Push:', config.odoo.enabled ? 'ATIVO' : 'DESATIVADO');
  if (config.odoo.enabled) console.log('  Odoo URL:', config.odoo.url);
  console.log('  ---');
  console.log('  [CNP JA]');
  console.log('  API:', config.cnpjaApiBase);
  console.log('  Token:', config.cnpjaApiToken ? 'COMERCIAL' : 'PUBLICA (sem IE)');
  console.log('  ---');
  console.log('  [TUDOENTREGUE]');
  console.log('  Configurado:', config.isTeConfigured ? 'SIM' : 'NAO');
  if (config.isTeConfigured) {
    console.log('  Base URL:', config.tudoentregue.baseUrl);
    console.log('  AppKey: ***' + config.tudoentregue.appKey.slice(-4));
  }
  console.log('===========================================================');
  console.log('');

  // --- Auto-sync TudoEntregue: DESATIVADO ---
  // Agora o envio e manual via botao "TudoEntregue" na fatura (POST /api/v1/te/send-invoice)
  console.log('  ---');
  console.log('  [SISPAG - PIX PAGAMENTOS]');
  console.log('  Credencial:', config.sispag.credencial ? '***' + config.sispag.credencial.substring(config.sispag.credencial.length - 4) : 'NAO CONFIGURADA');
  console.log('  Agencia:', config.sispag.pagadorAgencia, '| Conta:', config.sispag.pagadorConta);
  console.log('  CNPJ:', config.sispag.pagadorDocumento);
  console.log('  [TE-AUTO-SYNC] DESATIVADO - Envio manual via botao na fatura');
  console.log('  ---');
  console.log('  [SIEG NF-e/NFS-e]');
  console.log('  Client ID: ' + (config.sieg.clientId ? '***' + config.sieg.clientId.slice(-4) : 'NAO CONFIGURADO'));
  console.log('  OAuth Token: ' + (config.sieg.oauthToken ? '***' + config.sieg.oauthToken.slice(-4) : 'NAO CONFIGURADO'));
  console.log('  API Key: ' + (config.sieg.apiKey ? '***' + config.sieg.apiKey.slice(-4) : 'NAO CONFIGURADO'));
  console.log('  TP Amb: ' + (config.sieg.tpAmb === '1' ? 'PRODUCAO' : 'HOMOLOGACAO'));
  var siegReady = config.odoo.enabled && config.sieg.clientId && config.sieg.apiKey && config.sieg.oauthToken;
  console.log('  Polling: ' + (siegReady ? 'ATIVO (' + (SIEG_POLL_INTERVAL_MS / 1000) + 's)' : 'DESATIVADO'));
  console.log('  ---');
  console.log('  [CONSULTFLEX]');
  console.log('  API Key: ' + (config.consultflex.apiKey ? '***' + config.consultflex.apiKey.slice(-4) : 'NAO CONFIGURADO'));
  console.log('  Polling: ' + (config.odoo.enabled && config.consultflex.apiKey ? 'ATIVO (' + (CF_POLL_INTERVAL_MS / 1000) + 's)' : 'DESATIVADO'));
  console.log('  ---');
  console.log('  [ITAU PAYMENT STATUS]');
  console.log('  PIX/Boleto Polling: ' + (config.odoo.enabled && config.itau.clientId ? 'ATIVO (' + (ITAU_PAY_POLL_MS / 1000) + 's)' : 'DESATIVADO'));
  console.log('  Extrato Auto-Import: ' + (config.odoo.enabled && config.itau.clientId ? 'ATIVO (' + (ITAU_EXTRATO_IMPORT_MS / 1000) + 's)' : 'DESATIVADO'));
  console.log('  Diário Banco: ' + (process.env.ODOO_BANK_JOURNAL_NAME || 'Diário Banco Itaú') + ' (ID: ' + (process.env.ODOO_BANK_JOURNAL_ID || 'auto') + ')');
  console.log('  Status Routes: /api/v1/itau/status/*');

  // --- Auto-setup de campos Itau no Odoo ---
  // DESABILITADO: Os campos e a aba Itaú já foram criados no Odoo Studio.
  // NÃO reativar — cria abas/campos duplicados no Odoo.
  // Se precisar, rodar manualmente: node -e "require('./services/odoo-field-setup').setupItauFields().then(r=>console.log(r))"
  if (false && config.odoo.enabled) {
    setTimeout(function() {
      var fieldSetup = require('./services/odoo-field-setup');
      fieldSetup.setupItauFields().then(function(result) {
        if (result.created > 0) {
          console.log('  [FIELD-SETUP] ' + result.created + ' campo(s) Itau criado(s) no Odoo');
          if (result.viewUpdated) {
            console.log('  [FIELD-SETUP] Aba Itau adicionada ao form view');
          }
        } else if (result.skipped > 0) {
          console.log('  [FIELD-SETUP] ' + result.skipped + ' campo(s) Itau ja existem no Odoo');
        }
      }).catch(function(err) {
        console.error('  [FIELD-SETUP] Erro:', err.message);
      });
    }, 5000); // Run after 5s (after server is ready but before first poll)
  }

  // Iniciar polling SIEG
  startSiegPolling();

  // Iniciar polling ConsultFlex
  startCfPolling();

  // Iniciar polling status pagamento Itaú (PIX + Boleto)
  startItauPayPolling();

  // Iniciar importação automática de extrato bancário
  startItauExtratoImport();

  // Iniciar polling de situação TudoEntregue -> Odoo (Status da fabricação)
  startTeSituationPolling();
});

module.exports = app;
