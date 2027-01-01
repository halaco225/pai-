require('dotenv').config();
// Set PLAYWRIGHT_BROWSERS_PATH before anything else can require('playwright')
// browser-launch.js does this at module load time — require it early so the
// env var override takes effect before any lazy pipeline require() runs.
require('./services/browser-launch');
const express = require('express');
const session = require('express-session');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { initDB, initVelocityDB, initIntelDB } = require('./services/db');

const app = express();
const PORT = process.env.PORT || 3000;

// Trust Render's reverse proxy so secure cookies work over HTTPS
app.set('trust proxy', 1);

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Session
app.use(session({
  secret: process.env.SESSION_SECRET || 'pai-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 8 * 60 * 60 * 1000 // 8 hours
  }
}));

// One page until a new password is picked. See middleware/must-change.js.
app.use(require('./middleware/must-change'));

// express.static would otherwise hand /tracker.html straight to someone the
// /tracker route turns away. Same door, same lock.
app.get('/tracker.html', (req, res) => res.redirect('/tracker'));

// Static files
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    // The walk page is the whole app, so a browser holding yesterday's copy
    // runs yesterday's code against today's server — which is how one
    // computer showed a different guide from another on the same link.
    // Always revalidate the pages; the pictures can be kept.
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));


// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/pl', require('./routes/pl'));
app.use('/api/recap', require('./routes/recap'));
app.use('/api/daily', require('./routes/daily'));
app.use('/api/alignment', require('./routes/alignment'));
app.use('/api/velocity', require('./routes/velocity'));
app.use('/api/intel', require('./routes/intel'));
app.use('/api/brief', require('./routes/brief'));
app.use('/api/tracker', require('./routes/tracker'));
app.use('/api/audits', require('./routes/audits'));
app.use('/api/frs', require('./routes/frs'));
app.use('/api/labor', require('./routes/labor'));
app.use('/api/aop', require('./routes/aop'));
app.use('/api/agent', require('./routes/agent'));

app.get('/change-password', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'change-password.html'));
});

app.get('/admin/users', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  if (!req.session.user.admin) return res.status(403).send('Forbidden.');
  res.sendFile(path.join(__dirname, 'public', 'admin-users.html'));
});

// Serve login page as default
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// The readiness walk itself — no login. Shift leaders have no P.AI account;
// Harold texts them this link from his own phone.
app.get('/audit', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'audit.html'));
});

// Protected pages — redirect to login if not authenticated
app.get('/audits', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'audits.html'));
});

app.get('/dashboard', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// The one door to the two recap tools below; both keep their own page.
app.get('/recap-builder', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'recap-builder.html'));
});

app.get('/pl-analyzer', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'pl-analyzer.html'));
});

app.get('/weekly-recap', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'weekly-recap.html'));
});

app.get('/frs', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'frs.html'));
});

app.get('/labor', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'labor.html'));
});

app.get('/aop', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'aop.html'));
});

app.get('/daily-intel', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'daily-intel.html'));
});

app.get('/intel', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'intel.html'));
});

app.get('/velocity', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'velocity.html'));
});

app.get('/tracker', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  if (req.session.user.tracker === false) {
    return res.sendFile(path.join(__dirname, 'public', 'tracker-request.html'));
  }
  res.sendFile(path.join(__dirname, 'public', 'tracker.html'));
});

// Health check. The uptime is there to answer one question from outside:
// did this come back up a minute ago? A walk that could not be sent and a
// server that had just restarted look the same from a phone in a kitchen.
app.get('/health', (req, res) => res.json({
  status: 'ok', version: '1.0.0', uptimeSec: Math.round(process.uptime()),
}));

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal server error', message: err.message });
});

// Node kills the process over a promise nobody caught, and Express 4 catches
// none of them for you: one route that threw took the whole service down,
// which is everyone else's walk as well, not just that one request. Staying
// up with a stack in the log beats taking the shift with us.
process.on('unhandledRejection', (err) => {
  console.error('unhandled rejection:', err && err.stack || err);
});

app.listen(PORT, async () => {
  console.log(`\n🍕 P.AI is running on http://localhost:${PORT}`);
  console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`   Claude model: claude-sonnet-4-20250514`);
  try {
    await initDB();
    console.log(`   Database: connected ✓`);
  } catch (err) {
    console.log(`   Database: not configured (${err.message})`);
  }
  try {
    await initVelocityDB();
    console.log(`   Velocity DB: initialized ✓`);
  } catch (err) {
    console.log(`   Velocity DB: init failed (${err.message})`);
  }
  try {
    await initIntelDB();
    console.log(`   Intel DB: initialized ✓`);
  } catch (err) {
    console.log(`   Intel DB: init failed (${err.message})`);
  }
  try {
    await require('./services/frs-db').initFrsDB();
    console.log(`   FRS DB: initialized ✓`);
  } catch (err) {
    console.log(`   FRS DB: init failed (${err.message})`);
  }
  try {
    await require('./services/labor-db').initLaborDB();
    console.log(`   Labor DB: initialized ✓`);
    const plans = await require('./services/labor-seed').loadPlans();
    console.log(`   Labor plan: ${plans.rows} rows from ${plans.files} file(s) ✓`);
  } catch (err) {
    console.log(`   Labor DB: init failed (${err.message})`);
  }
  try {
    await require('./services/aop-db').initAopDB();
    console.log(`   AOP DB: initialized ✓`);
  } catch (err) {
    console.log(`   AOP DB: init failed (${err.message})`);
  }
  try {
    await require('./services/db').initCredentialsDB();
    await require('./services/audit-templates').initAuditTemplates();
    await require('./services/audit-walks').initAuditWalks();
    console.log(`   Audit templates: initialized ✓`);
  } catch (err) {
    console.log(`   Audit templates: init failed (${err.message})`);
  }
  try {
    require('./services/scheduler').start();
  } catch (err) {
    console.log(`   Scheduler: failed to start (${err.message})`);
  }
  try {
    require('./services/rc-people').logRosterDrift();
  } catch (err) {
    console.log(`   Roster: drift check failed (${err.message})`);
  }
  try {
    const briefSms = require('./services/brief-sms');
    const rcDb     = require('./services/rc-db');
    if (process.env.ENABLE_BRIEF_SMS === 'false') {
      console.log('   Brief SMS: disabled (ENABLE_BRIEF_SMS=false)');
    } else if (!rcDb.isConfigured()) {
      console.log('   Brief SMS: idle — SUPABASE_URL / SUPABASE_SERVICE_KEY not set');
    } else {
      // Its own 2-minute timer, not the scheduler's 15-minute tick: an :05
      // target cannot be hit by a 15-minute cadence, which would scatter an
      // 8:05 text anywhere up to 8:20.
      setInterval(() => {
        briefSms.tick().catch(e => console.error('[BriefSMS] tick:', e.message));
      }, 2 * 60 * 1000);
      const at = process.env.PAI_BRIEF_SEND_LOCAL_TIME || '08:05';
      console.log(`   Brief SMS: armed ✓ (every 2m, ${at} local, to ${briefSms.recipients().join(', ') || 'nobody'})`);
    }
  } catch (err) {
    console.log(`   Brief SMS: failed to start (${err.message})`);
  }
  try {
    if (require('./services/db').getPool()) {
      // Last week's FRS at 9 a.m. Eastern; tick never throws and skips a loaded week.
      const frsPull = require('./services/frs-pull');
      setInterval(() => frsPull.tick(new Date()), 10 * 60 * 1000);
      console.log(process.env.FRS_AUTO_PULL === 'off' ? '   FRS pull: off (FRS_AUTO_PULL=off)' : '   FRS pull: armed ✓ (every 10m, 09:00 Eastern)');
    } else {
      console.log('   FRS pull: idle — no database');
    }
  } catch (err) {
    console.log(`   FRS pull: failed to start (${err.message})`);
  }
  console.log('');
});
