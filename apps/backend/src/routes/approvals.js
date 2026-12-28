// Public "Approve all" links from the morning order email. No login: the random,
// single-use, expiring token in the link is the credential.
const router = require('express').Router();
const automation = require('../services/purchasing/automation');

router.get('/approvals/:token', async (req, res, next) => {
  try { res.json(await automation.describeApproval(req.params.token)); } catch (e) { next(e); }
});

router.post('/approvals/:token', async (req, res, next) => {
  try { res.json(await automation.approve(req.params.token)); } catch (e) { next(e); }
});

module.exports = router;
