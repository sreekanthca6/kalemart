// Public "Approve all" links from the morning order email. No login: the random,
// single-use, expiring token in the link is the credential.
const router = require('express').Router();
const automation = require('../services/purchasing/automation');
const gmail = require('../services/gmail');
const { runWithTenant } = require('../db/tenantQuery');
const { logEvent } = require('../observability/log');

const APP_URL = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');

// Google sends the owner back here after "Connect Gmail"
router.get('/gmail/callback', async (req, res) => {
  const back = params => res.redirect(`${APP_URL}/purchasing?${new URLSearchParams({ tab: 'settings', ...params })}`);
  if (req.query.error) return back({ gmail: 'error', message: req.query.error === 'access_denied' ? 'Access was not allowed' : String(req.query.error) });
  try {
    const tenantId = gmail.tenantFromState(req.query.state);
    const email = await runWithTenant(tenantId, () => gmail.saveConnection(String(req.query.code || '')));
    back({ gmail: 'connected', email });
  } catch (err) {
    logEvent('gmail_connect_failed', { error: err.message });
    back({ gmail: 'error', message: err.message });
  }
});

router.get('/approvals/:token', async (req, res, next) => {
  try { res.json(await automation.describeApproval(req.params.token)); } catch (e) { next(e); }
});

router.post('/approvals/:token', async (req, res, next) => {
  try { res.json(await automation.approve(req.params.token)); } catch (e) { next(e); }
});

module.exports = router;
