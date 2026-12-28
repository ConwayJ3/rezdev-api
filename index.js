require('dotenv').config();
require('express-async-errors');

const express    = require('express');
const rateLimit = require('express-rate-limit');
const cors       = require('cors');
const helmet     = require('helmet');
const morgan     = require('morgan');

// Routes
const authRoutes        = require('./routes/auth');
const projectRoutes     = require('./routes/projects');
const phaseRoutes       = require('./routes/phases');
const projectEventRoutes = require('./routes/projectEvents');
const budgetRoutes      = require('./routes/budget');
const messageRoutes     = require('./routes/messages');
const fileRoutes        = require('./routes/files');
const contractorRoutes  = require('./routes/contractors');
const userRoutes        = require('./routes/users');
const pwRoutes          = require('./routes/prevailingWage');
const {
  coRouter, selRouter, ctrRouter, payRouter, wrnRouter, qcRouter, rfpRouter, pContractorRouter, lenderDrawRouter, pFileRouter, lienRouter, publicRfpRouter, myRfpRouter, tmplRouter, gcDrawRouter, inspRouter, invRouter, delayRouter, closingRouter, leadRouter
} = require('./routes/projectRoutes');

const app = express();
app.set('trust proxy', 1); // Trust Railway's proxy

// Rate limiting
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20, // stricter for login
  message: { error: 'Too many login attempts, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/auth', authLimiter);
const { siteRouter, publicSiteRouter } = require('./routes/siteAccess');
const signwellRouter = require('./routes/signwell');
const contractTemplateRoutes = require('./routes/contractTemplates');
const driveRouter    = require('./routes/drive');
// ── Security & Parsing ────────────────────────────────────────────
// CORS must run BEFORE the rate limiter so that 429 responses still carry
// Access-Control-Allow-Origin headers — otherwise a rate-limit rejection shows
// up in the browser as a misleading "CORS error" instead of "429 rate limited".
app.use(helmet());
app.use(cors({
  origin: (process.env.ALLOWED_ORIGINS || 'http://localhost:3000').split(','),
  methods: ['GET','POST','PUT','DELETE','OPTIONS'],
  allowedHeaders: ['Content-Type','Authorization'],
  credentials: true,
}));
app.use(generalLimiter);
app.use(express.json({ limit: '10mb' }));
app.use('/signwell', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if(req.method === 'OPTIONS') return res.sendStatus(200);
  next();
}, signwellRouter);
app.use(express.urlencoded({ extended: true }));
if(process.env.NODE_ENV !== 'test') app.use(morgan('dev'));

// ── Health check ──────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'rezdev-api',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    supabase_url: process.env.SUPABASE_URL,
  });
});

// ── Auth ──────────────────────────────────────────────────────────
app.use('/auth', authRoutes);

// ── Project-scoped routes ─────────────────────────────────────────
app.use('/projects', projectRoutes);
app.use('/projects/:projectId/phases',         phaseRoutes);
app.use('/projects/:projectId/events',         projectEventRoutes);
app.use('/projects/:projectId/budget',         budgetRoutes);
app.use('/projects/:projectId/messages',       messageRoutes);
// Also unscoped, so a contractor or client can list their conversations
// across projects before choosing one (GET /messages/mine).
app.use('/messages',                           messageRoutes);
// signed-url only; everything else falls through to fileRoutes below
app.use('/projects/:projectId/files',          pFileRouter);
app.use('/projects/:projectId/files',          fileRoutes);
app.use('/projects/:projectId/change-orders',  coRouter);
app.use('/projects/:projectId/contractors',    pContractorRouter);
app.use('/projects/:projectId/lien-waivers',  lienRouter);
app.use('/rfps',                              myRfpRouter);
app.use('/rfp',                               publicRfpRouter);
// A whole crew arriving together shares one site WiFi address, so this cannot
// be tight - but it is a public write endpoint and the general 500/15min is
// meant for a logged-in session, not an open door.
const scanLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  message: { error: 'Too many sign-in attempts from this network. Wait a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/site', scanLimiter);
app.use('/site',                              publicSiteRouter);
app.use('/site-access',                       siteRouter);
app.use('/pm-templates',                      tmplRouter);
app.use('/lead-items',                        leadRouter);
app.use('/integrations/quickbooks',           require('./routes/quickbooks'));
app.use('/drive',                             require('./routes/drive'));
app.use('/projects/:projectId/gc-draws',      gcDrawRouter);
app.use('/projects/:projectId/inspections',   inspRouter);
app.use('/projects/:projectId/investments',   invRouter);
app.use('/projects/:projectId/delays',        delayRouter);
app.use('/projects/:projectId/closing-costs', closingRouter);
app.use('/drive', driveRouter);
app.use('/projects/:projectId/selections',     selRouter);
app.use('/projects/:projectId/contracts',      ctrRouter);
app.use('/projects/:projectId/payments',       payRouter);
app.use('/projects/:projectId/warranties',     wrnRouter);
app.use('/projects/:projectId/qc',             qcRouter);
app.use('/projects/:projectId/lender-draws',    lenderDrawRouter);

// ── Top-level routes ──────────────────────────────────────────────
app.use('/contractors', contractorRoutes);
app.use('/contract-templates', contractTemplateRoutes);
app.use('/wage-determinations', pwRoutes);
app.use('/users',       userRoutes);
app.use('/companies',   userRoutes);
app.use('/projects/:projectId/rfps', rfpRouter);

// ── 404 ───────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// ── Global error handler ──────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[RezDev API Error]', err.message, err.stack);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error:   err.message || 'Internal server error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
  });
});

// ── Start ─────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n🚀 RezDev API running on port ${PORT}`);
  console.log(`   Supabase: ${process.env.SUPABASE_URL}`);
  console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`   Health: http://localhost:${PORT}/health\n`);
});

module.exports = app;
