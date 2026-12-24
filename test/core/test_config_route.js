/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or modify
 *    it under the terms of the GNU Affero General Public License, version 3,
 *    as published by the Free Software Foundation.
 *
 *    This program is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Affero General Public License for more details.
 *
 *    You should have received a copy of the GNU Affero General Public License
 *    along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

'use strict';

const chai = require('chai');
const expect = chai.expect;

const ncm = require('../../core/network_config_mgr.js');
const txn = require('../../core/config_transaction.js');
const pl = require('../../plugins/plugin_loader.js');
const util = require('../../util/util.js');
const serviceStatus = require('../../core/service_status.js');
const ns = require('../../core/network_setup.js');
const configRouter = require('../../service/routes/config.js');

describe('Test config service routes', function() {
  this.timeout(30000);

  /*
   * The /set route is registered as:
   *
   *   router.post('/set', jsonParser, async handler)
   *
   * We intentionally invoke only the final route handler here because the
   * test supplies an already-parsed req.body. This keeps the regression test
   * focused on the transactionOp control flow without adding another HTTP
   * testing dependency.
   */
  const getHandler = (path) => {
    const layer = configRouter.stack.find(
      (entry) => entry.route && entry.route.path === path
    );

    expect(layer, `POST ${path} route should be registered`).to.exist;

    const handlers = layer.route.stack.map((entry) => entry.handle);
    const handler = handlers[handlers.length - 1];

    expect(handler, `POST ${path} route handler should be registered`).to.be.a('function');

    return handler;
  };

  const getSetHandler = () => getHandler('/set');

  const createResponse = () => {
    const response = {
      statusCalls: [],
      jsonCalls: [],
      status(code) {
        this.statusCalls.push(code);
        return this;
      },
      json(payload) {
        this.jsonCalls.push(payload);
        return this;
      },
    };

    return response;
  };

  it('should reject an unknown transactionOp before config processing', async () => {
    const originalAcquireConfigRWLock = ncm.acquireConfigRWLock;
    const originalValidateConfig = ncm.validateConfig;
    const originalValidateNcidOrReqId = ncm.validateNcidOrReqId;
    const originalTryApplyConfig = ncm.tryApplyConfig;
    const originalSaveConfig = ncm.saveConfig;

    let acquireConfigRWLockCalls = 0;
    let validateConfigCalls = 0;
    let validateNcidOrReqIdCalls = 0;
    let tryApplyConfigCalls = 0;
    let saveConfigCalls = 0;

    try {
      /*
       * Execute the route's callback immediately instead of acquiring the
       * real config lock. This keeps the test isolated from Redis and avoids
       * changing lock state on the host running the test.
       */
      ncm.acquireConfigRWLock = async (callback) => {
        acquireConfigRWLockCalls++;
        return callback();
      };

      ncm.validateConfig = async () => {
        validateConfigCalls++;
        return [];
      };

      ncm.validateNcidOrReqId = async () => {
        validateNcidOrReqIdCalls++;
        return [];
      };

      ncm.tryApplyConfig = async () => {
        tryApplyConfigCalls++;
        return [];
      };

      ncm.saveConfig = async () => {
        saveConfigCalls++;
      };

      const req = {
        body: {
          transactionOp: 'bogus',
          version: 1,
        },
        url: '/set',
      };

      const res = createResponse();

      const handler = getSetHandler();
      await handler(req, res, () => {});

      expect(acquireConfigRWLockCalls)
        .to.equal(1, 'config lock wrapper should be entered once');

      expect(res.statusCalls)
        .to.deep.equal([400], 'invalid transactionOp should produce exactly one 400 response');

      expect(res.jsonCalls)
        .to.have.length(1, 'invalid transactionOp should produce exactly one response body');

      expect(res.jsonCalls[0])
        .to.deep.equal({
          errors: ['Unrecognized transactionOp in config: bogus'],
        });

      /*
       * These assertions are the important regression checks.
       *
       * With the known-buggy implementation, validateConfig() is reached
       * after the 400 response, so at least validateConfigCalls will be 1.
       * The fixed implementation returns immediately and therefore all
       * configuration-processing methods remain untouched.
       */
      expect(validateConfigCalls)
        .to.equal(0, 'validateConfig must not run after rejecting transactionOp');

      expect(validateNcidOrReqIdCalls)
        .to.equal(0, 'validateNcidOrReqId must not run after rejecting transactionOp');

      expect(tryApplyConfigCalls)
        .to.equal(0, 'tryApplyConfig must not run after rejecting transactionOp');

      expect(saveConfigCalls)
        .to.equal(0, 'saveConfig must not run after rejecting transactionOp');
    } finally {
      ncm.acquireConfigRWLock = originalAcquireConfigRWLock;
      ncm.validateConfig = originalValidateConfig;
      ncm.validateNcidOrReqId = originalValidateNcidOrReqId;
      ncm.tryApplyConfig = originalTryApplyConfig;
      ncm.saveConfig = originalSaveConfig;
    }
  });

  // validateConfig takes `incoming` so that a check meant for new input does not refuse a saved
  // config at boot or on revert
  describe('validateConfig incoming option', function() {
    const methods = ['acquireConfigRWLock', 'validateConfig', 'validateNcidOrReqId', 'tryApplyConfig',
      'saveConfig', 'getActiveConfig', 'saveTransactionRecord'];
    const originals = {};
    const originalBootId = txn._bootId;
    const originalWait = serviceStatus.waitUntilOk;
    let validateCalls;

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
      validateCalls = [];
      ncm.saveTransactionRecord = async () => {};
      txn._bootId = async () => "boot-1";
      serviceStatus.waitUntilOk = async () => [];
      ncm.acquireConfigRWLock = async (callback) => callback();
      ncm.validateConfig = async (config, options) => {
        validateCalls.push(options);
        return [];
      };
      ncm.validateNcidOrReqId = async () => [];
      ncm.tryApplyConfig = async () => [];
      ncm.saveConfig = async () => {};
      ncm.getActiveConfig = async () => ({ interface: {}, saved: true });
    });

    afterEach(() => {
      for (const m of methods)
        ncm[m] = originals[m];
      txn._bootId = originalBootId;
      serviceStatus.waitUntilOk = originalWait;
    });

    const post = async (path, body) => {
      const res = createResponse();
      await getHandler(path)({ body, url: path }, res, () => {});
      return res;
    };

    it('should validate a config posted to /set as incoming', async () => {
      const res = await post('/set', { interface: {} });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(validateCalls).to.deep.equal([{ incoming: true }]);
    });

    it('should apply the persisted config of a revert without validating it, as the automatic revert does', async () => {
      let res = await post('/set', { interface: {}, transactionOp: 'append', transID: 't1' });
      expect(res.statusCalls).to.deep.equal([200]);
      res = await post('/set', { transactionOp: 'revert', transID: 't1' });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(validateCalls).to.deep.equal([{ incoming: true }]);
    });

    it('should not validate the saved config of apply_current_config as incoming', async () => {
      const res = await post('/apply_current_config', {});
      expect(res.statusCalls).to.deep.equal([200]);
      expect(validateCalls).to.have.length(1);
      expect(validateCalls[0]).to.not.exist;
    });
  });

  describe('transactionTimeout', function() {
    const methods = ['acquireConfigRWLock', 'validateConfig', 'validateNcidOrReqId', 'tryApplyConfig',
      'saveConfig', 'getActiveConfig', 'saveTransactionRecord', 'getTransactionRecord'];
    const originals = {};
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const originalBootId = txn._bootId;
    const originalDelay = util.delay;
    const originalMarkAll = pl.markAllForRebuild;
    const originalWait = serviceStatus.waitUntilOk;
    const originalPrepare = ns.prepareEnvironment;
    const originalMarkPrepared = txn._markPrepared;
    let timers, callbacks, validated, applied, saved, store, lockTail, records, delays, markedAll, serviceResults, prepared;

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
      records = [];
      delays = [];
      markedAll = 0;
      ncm.saveTransactionRecord = async (record) => { records.push(JSON.parse(JSON.stringify(record))); };
      ncm.getTransactionRecord = async () => records.length ? JSON.parse(JSON.stringify(records[records.length - 1])) : null;
      txn._bootId = async () => "boot-1";
      util.delay = async (ms) => { delays.push(ms); };
      pl.markAllForRebuild = () => { markedAll++; };
      serviceResults = [];
      serviceStatus.waitUntilOk = async () => serviceResults.shift() || [];
      prepared = 0;
      ns.prepareEnvironment = async () => { prepared++; };
      txn._markPrepared = async () => {};
      timers = [];
      callbacks = [];
      validated = [];
      applied = [];
      saved = [];
      // persisted config under false, transaction config under true
      store = { false: { interface: {}, persisted: true }, true: null };
      // serialize like the real config RW lock, so a fired auto-revert waits for an in-flight /set
      lockTail = Promise.resolve();
      ncm.acquireConfigRWLock = (callback) => {
        const run = lockTail.then(() => callback());
        lockTail = run.catch(() => {});
        return run;
      };
      ncm.validateConfig = async (config) => { validated.push(JSON.parse(JSON.stringify(config))); return []; };
      ncm.validateNcidOrReqId = async () => [];
      ncm.tryApplyConfig = async (config) => { applied.push(JSON.parse(JSON.stringify(config))); return []; };
      ncm.saveConfig = async (config, inTransaction) => {
        const copy = JSON.parse(JSON.stringify(config));
        saved.push({ config: copy, inTransaction });
        store[inTransaction] = copy;
      };
      ncm.getActiveConfig = async (inTransaction) =>
        JSON.parse(JSON.stringify(store[inTransaction] || store[false]));
      global.setTimeout = (fn, ms) => { timers.push(ms); callbacks.push(fn); return { fake: true }; };
      global.clearTimeout = () => {};
    });

    afterEach(async () => {
      // close a transaction a failed case left open, so later cases start clean
      ncm.tryApplyConfig = async () => [];
      await post({ transactionOp: 'revert', transID: 't1' });
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      for (const m of methods)
        ncm[m] = originals[m];
      txn._bootId = originalBootId;
      util.delay = originalDelay;
      pl.markAllForRebuild = originalMarkAll;
      txn.revertedAtStart = false;
      serviceStatus.waitUntilOk = originalWait;
      ns.prepareEnvironment = originalPrepare;
      txn._markPrepared = originalMarkPrepared;
      txn.bootRevert = false;
    });

    const post = async (body) => {
      const res = createResponse();
      await getHandler('/set')({ body, url: '/set' }, res, () => {});
      return res;
    };

    const append = (extra) => post(Object.assign({ interface: {}, transactionOp: 'append', transID: 't1' }, extra));
    const revert = () => post({ transactionOp: 'revert', transID: 't1' });

    const hasTimeoutKey = (configs) => configs.some((c) => Object.prototype.hasOwnProperty.call(c, 'transactionTimeout'));

    it('should arm the revert timer with transactionTimeout and keep it out of the config', async () => {
      const res = await append({ transactionTimeout: 30 });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(timers).to.deep.equal([30000]);
      expect(hasTimeoutKey(validated)).to.equal(false);
      expect(hasTimeoutKey(applied)).to.equal(false);
      expect(hasTimeoutKey(saved.map((s) => s.config))).to.equal(false);
      expect((await revert()).statusCalls).to.deep.equal([200]);
    });

    it('should arm the revert timer with 120 s when transactionTimeout is absent', async () => {
      const res = await append({});
      expect(res.statusCalls).to.deep.equal([200]);
      expect(timers).to.deep.equal([120000]);
      expect((await revert()).statusCalls).to.deep.equal([200]);
    });

    it('should re-arm with 120 s on an append without transactionTimeout after one with it', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      expect((await append({})).statusCalls).to.deep.equal([200]);
      expect(timers).to.deep.equal([30000, 120000]);
      expect((await revert()).statusCalls).to.deep.equal([200]);
    });

    it('should accept the upper bound of 1200 s', async () => {
      const res = await append({ transactionTimeout: 1200 });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(timers).to.deep.equal([1200000]);
      expect((await revert()).statusCalls).to.deep.equal([200]);
    });

    for (const value of [0, -5, 1201, 1.5, '120', null]) {
      it(`should reject transactionTimeout ${JSON.stringify(value)} without applying or opening a transaction`, async () => {
        const res = await append({ transactionTimeout: value });
        expect(res.statusCalls).to.deep.equal([400]);
        expect(res.jsonCalls[0].errors[0]).to.match(/^Invalid transactionTimeout/);
        expect(applied).to.have.length(0);
        expect(saved).to.have.length(0);
        expect(timers).to.have.length(0);
        const commit = await post({ transactionOp: 'commit', transID: 't1' });
        expect(commit.statusCalls).to.deep.equal([400]);
        expect(commit.jsonCalls[0].errors[0]).to.match(/^No ongoing config change transaction/);
      });
    }

    it('should commit a config without transactionTimeout', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      const res = await post({ transactionOp: 'commit', transID: 't1' });
      expect(res.statusCalls).to.deep.equal([200]);
      const committed = saved[saved.length - 1];
      expect(committed.inTransaction).to.equal(false);
      expect(committed.config).to.not.have.property('transactionTimeout');
      expect(committed.config.interface).to.deep.equal({});
    });

    const commit = () => post({ transactionOp: 'commit', transID: 't1' });

    it('should skip a stale auto-revert that fires while a later append is applying', async () => {
      expect((await append({ transactionTimeout: 1 })).statusCalls).to.deep.equal([200]);
      const staleRevert = callbacks[0];
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      ncm.tryApplyConfig = async (config) => {
        applied.push(JSON.parse(JSON.stringify(config)));
        await held;
        return [];
      };
      try {
        const pending = append({ transactionTimeout: 300 });
        await new Promise((resolve) => setImmediate(resolve));
        expect(applied).to.have.length(2, 'the second append should be applying');
        const staleDone = staleRevert();
        release();
        const res = await pending;
        await staleDone;
        expect(res.statusCalls).to.deep.equal([200]);
        expect(applied).to.have.length(2, 'the stale auto-revert must not apply the persisted config');
        expect(timers).to.deep.equal([1000, 300000]);
        expect((await commit()).statusCalls).to.deep.equal([200]);
      } finally {
        release();
      }
    });

    it('should skip an auto-revert that fires after a commit', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      expect((await commit()).statusCalls).to.deep.equal([200]);
      const savedBefore = saved.length;
      await callbacks[0]();
      expect(applied).to.have.length(1);
      expect(saved).to.have.length(savedBefore);
      const res = await commit();
      expect(res.statusCalls).to.deep.equal([400]);
      expect(res.jsonCalls[0].errors[0]).to.match(/^No ongoing config change transaction/);
    });

    it('should skip an auto-revert that fires after a manual revert', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      expect((await revert()).statusCalls).to.deep.equal([200]);
      expect(applied).to.have.length(2);
      await callbacks[0]();
      expect(applied).to.have.length(2);
      // a new transaction opened afterwards is left alone
      expect((await append({})).statusCalls).to.deep.equal([200]);
      await callbacks[0]();
      expect(applied).to.have.length(3);
      expect((await commit()).statusCalls).to.deep.equal([200]);
    });

    it('should skip an auto-revert that fires while a commit is saving', async () => {
      expect((await append({ transactionTimeout: 1 })).statusCalls).to.deep.equal([200]);
      const staleRevert = callbacks[0];
      const originalSave = ncm.saveConfig;
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      ncm.saveConfig = async (config, inTransaction) => {
        await held;
        return originalSave(config, inTransaction);
      };
      try {
        const pending = commit();
        await new Promise((resolve) => setImmediate(resolve));
        const staleDone = staleRevert();
        release();
        const res = await pending;
        await staleDone;
        expect(res.statusCalls).to.deep.equal([200]);
        expect(applied).to.have.length(1, 'the stale auto-revert must not apply the persisted config');
        expect(store[false]).to.deep.equal(store[true]);
      } finally {
        release();
      }
    });

    it('should auto-revert to the persisted config when the current window expires', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      await callbacks[0]();
      expect(applied).to.have.length(2);
      expect(applied[1]).to.deep.equal({ interface: {}, persisted: true });
      const res = await commit();
      expect(res.statusCalls).to.deep.equal([400]);
      expect(res.jsonCalls[0].errors[0]).to.match(/^No ongoing config change transaction/);
    });

    const last = () => records[records.length - 1];
    const get = async (path) => {
      const res = createResponse();
      res.sendCalls = [];
      res.send = function(payload) { this.sendCalls.push(payload); return this; };
      const layer = configRouter.stack.find((entry) => entry.route && entry.route.path === path && entry.route.methods.get);
      await layer.route.stack[layer.route.stack.length - 1].handle({ url: path }, res, () => {});
      return res;
    };

    it('should save the candidate and a pending record before applying an append', async () => {
      let savedBeforeApply = null;
      ncm.tryApplyConfig = async (config) => {
        savedBeforeApply = { saved: saved.slice(), records: records.slice() };
        applied.push(config);
        return [];
      };
      const before = Date.now();
      const res = await append({ transactionTimeout: 30 });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(savedBeforeApply.saved).to.have.length(1);
      expect(savedBeforeApply.saved[0].inTransaction).to.equal(true);
      expect(savedBeforeApply.saved[0].config.ncid).to.equal(res.jsonCalls[0].ncid);
      expect(savedBeforeApply.records).to.have.length(1);
      expect(savedBeforeApply.records[0]).to.include({ transID: 't1', state: 'pending', bootId: 'boot-1' });
      expect(last().deadline).to.be.within(before + 30000, Date.now() + 30000);
      expect(saved).to.have.length(1, 'the candidate is not saved again after the apply');
    });

    it('should record a commit', async () => {
      expect((await append({})).statusCalls).to.deep.equal([200]);
      const since = last().since;
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect(last()).to.include({ transID: 't1', state: 'committed', reason: 'commit', since });
      expect(last()).to.not.have.property('deadline');
      expect(last()).to.not.have.property('errors');
    });

    it('should keep the opening time when an append extends the transaction', async () => {
      expect((await append({})).statusCalls).to.deep.equal([200]);
      const since = last().since;
      await new Promise((resolve) => setImmediate(resolve));
      expect((await append({ transactionTimeout: 300 })).statusCalls).to.deep.equal([200]);
      expect(last()).to.include({ state: 'pending', since });
      expect((await commit()).statusCalls).to.deep.equal([200]);
    });

    it('should record an automatic revert', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      await callbacks[0]();
      expect(last()).to.deep.include({ transID: 't1', state: 'reverted', reason: 'timeout', errors: [] });
      expect(delays).to.have.length(0);
      expect(markedAll).to.equal(0);
    });

    it('should retry a failed automatic revert once as a full reapply and record the result', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      const results = [['dhcp failed'], []];
      ncm.tryApplyConfig = async (config) => { applied.push(config); return results.shift(); };
      await callbacks[0]();
      expect(applied).to.have.length(3);
      expect(applied[2]).to.deep.equal({ interface: {}, persisted: true });
      expect(delays).to.deep.equal([10000]);
      expect(markedAll).to.equal(1);
      expect(last()).to.deep.include({ state: 'reverted', reason: 'timeout', errors: [] });
    });

    it('should record a revert that still fails after the retry', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      ncm.tryApplyConfig = async (config) => { applied.push(config); return ['dhcp failed']; };
      await callbacks[0]();
      expect(applied).to.have.length(3, 'one retry, no more');
      expect(last()).to.deep.include({ state: 'revert_failed', reason: 'timeout', errors: ['dhcp failed'] });
      const res = await commit();
      expect(res.statusCalls).to.deep.equal([400]);
    });

    // the candidate fails to apply, the persisted config applies
    const failCandidate = () => {
      const calls = [];
      ncm.tryApplyConfig = async (config, dryRun, rollback) => {
        applied.push(JSON.parse(JSON.stringify(config)));
        calls.push(rollback);
        return config.persisted ? [] : ['bad config'];
      };
      return calls;
    };

    it('should roll a failed append back the checked way', async () => {
      const rollbacks = failCandidate();
      const res = await append({});
      expect(res.statusCalls).to.deep.equal([400]);
      expect(res.jsonCalls[0].errors).to.deep.equal(['bad config']);
      expect(rollbacks).to.deep.equal([false, false], 'neither apply runs the unchecked rollback of tryApplyConfig');
      expect(applied[1]).to.deep.equal({ interface: {}, persisted: true });
      expect(last()).to.deep.include({ transID: 't1', state: 'reverted', reason: 'apply_failed', errors: [] });
      const commitRes = await commit();
      expect(commitRes.statusCalls).to.deep.equal([400]);
      expect(commitRes.jsonCalls[0].errors[0]).to.match(/^No ongoing config change transaction/);
      expect(timers).to.have.length(0);
    });

    it('should record a failed append whose rollback fails too', async () => {
      ncm.tryApplyConfig = async (config) => { applied.push(config); return ['wan gone']; };
      expect((await append({})).statusCalls).to.deep.equal([400]);
      expect(applied).to.have.length(3, 'the candidate, the rollback and its one retry');
      expect(markedAll).to.equal(1);
      expect(last()).to.deep.include({ state: 'revert_failed', reason: 'apply_failed', errors: ['wan gone'] });
    });

    it('should close an open transaction when an extending append fails', async () => {
      expect((await append({})).statusCalls).to.deep.equal([200]);
      failCandidate();
      expect((await append({})).statusCalls).to.deep.equal([400]);
      expect(last()).to.include({ state: 'reverted', reason: 'apply_failed' });
      expect((await commit()).statusCalls).to.deep.equal([400]);
      const count = applied.length;
      await callbacks[0]();
      expect(applied).to.have.length(count, 'the dropped timer does not revert again');
    });

    it('should run a requested revert like the automatic one and record its failure', async () => {
      expect((await append({})).statusCalls).to.deep.equal([200]);
      let res = await revert();
      expect(res.statusCalls).to.deep.equal([200]);
      expect(res.jsonCalls[0]).to.deep.equal({ errors: [], ncid: '' }, 'the persisted config keeps its ncid');
      expect(last()).to.deep.include({ state: 'reverted', reason: 'revert', errors: [] });
      expect((await append({})).statusCalls).to.deep.equal([200]);
      ncm.tryApplyConfig = async () => ['dhcp failed'];
      res = await revert();
      expect(res.statusCalls).to.deep.equal([400]);
      expect(res.jsonCalls[0].errors).to.deep.equal(['dhcp failed']);
      expect(last()).to.deep.include({ state: 'revert_failed', reason: 'revert', errors: ['dhcp failed'] });
    });

    it('should retry a revert whose LAN services do not come back', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      serviceResults = [['service firerouter_dhcp is failed'], []];
      await callbacks[0]();
      expect(applied).to.have.length(3);
      expect(markedAll).to.equal(1);
      expect(last()).to.deep.include({ state: 'reverted', reason: 'timeout', errors: [] });
    });

    it('should record a revert whose LAN services stay down', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      serviceResults = [['service firerouter_dhcp is failed'], ['service firerouter_dhcp is failed']];
      await callbacks[0]();
      expect(last()).to.deep.include({ state: 'revert_failed', reason: 'timeout', errors: ['service firerouter_dhcp is failed'] });
    });

    const applyCurrent = async () => {
      const res = createResponse();
      await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
      return res;
    };

    it('should apply the candidate again in apply_current_config during a transaction, never saving it as persisted', async () => {
      expect((await append({ candidate: 1 })).statusCalls).to.deep.equal([200]);
      const savedBefore = saved.length;
      const rollbacks = [];
      const tryApply = ncm.tryApplyConfig;
      ncm.tryApplyConfig = async (config, dryRun, rollback) => { rollbacks.push(rollback); return tryApply(config); };
      const res = await applyCurrent();
      expect(res.statusCalls).to.deep.equal([200]);
      expect(applied[applied.length - 1]).to.include({ candidate: 1 });
      expect(rollbacks).to.deep.equal([false]);
      expect(saved).to.have.length(savedBefore, 'neither the persisted nor the transaction config is written');
      expect(store[false]).to.deep.equal({ interface: {}, persisted: true });
      expect(txn.isOpen()).to.equal(true);
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect((await applyCurrent()).statusCalls).to.deep.equal([200]);
      expect(saved).to.have.length(savedBefore + 2, 'the commit, then apply_current_config saving the persisted config as before');
      expect(saved[saved.length - 1].inTransaction).to.not.be.ok;
    });

    it('should roll the transaction back the checked way when apply_current_config fails on its candidate', async () => {
      expect((await append({})).statusCalls).to.deep.equal([200]);
      failCandidate();
      const res = await applyCurrent();
      expect(res.statusCalls).to.deep.equal([200], 'the box runs the verified persisted config');
      expect(last()).to.deep.include({ state: 'reverted', reason: 'apply_failed', errors: [] });
      expect(txn.isOpen()).to.equal(false);
    });

    it('should keep the transaction open while the automatic revert applies', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      let openDuringApply = null;
      ncm.tryApplyConfig = async (config) => { openDuringApply = txn.isOpen(); applied.push(config); return []; };
      await callbacks[0]();
      expect(openDuringApply).to.equal(true, '/active shows the candidate until the persisted config has replaced it');
      expect(txn.isOpen()).to.equal(false);
    });

    it('should reapply the effective config with a checked rollback only while a transaction is open', async () => {
      const rollbacks = [];
      ncm.tryApplyConfig = async (config, dryRun, rollback) => { rollbacks.push(rollback); applied.push(config); return config.persisted ? [] : ['radio busy']; };
      expect(await txn.reapplyEffectiveConfig({ interface: {} })).to.deep.equal(['radio busy']);
      expect(rollbacks).to.deep.equal([true], 'outside a transaction tryApplyConfig rolls back as before');
      ncm.tryApplyConfig = async (config) => { applied.push(config); return []; };
      expect((await append({})).statusCalls).to.deep.equal([200]);
      rollbacks.length = 0;
      ncm.tryApplyConfig = async (config, dryRun, rollback) => { rollbacks.push(rollback); applied.push(config); return config.persisted ? [] : ['radio busy']; };
      expect(await txn.reapplyEffectiveConfig(await txn.getEffectiveConfig())).to.deep.equal([]);
      expect(rollbacks).to.deep.equal([false, false]);
      expect(last()).to.deep.include({ state: 'reverted', reason: 'apply_failed' });
      expect(txn.isOpen()).to.equal(false);
    });

    it('should return the transaction record without the boot id', async () => {
      let res = await get('/transaction');
      expect(res.statusCalls).to.deep.equal([404]);
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      res = await get('/transaction');
      expect(res.jsonCalls[0]).to.include({ transID: 't1', state: 'pending' });
      expect(res.jsonCalls[0]).to.have.property('deadline');
      expect(res.jsonCalls[0]).to.not.have.property('bootId');
    });

    describe('recover at start', function() {
      const pending = (extra) => Object.assign({ transID: 't1', state: 'pending', since: 1, deadline: 2, bootId: 'boot-1' }, extra);
      const active = { interface: {}, persisted: true, ncid: 'n-old' };
      let dryRuns;

      beforeEach(() => {
        dryRuns = [];
        store = { false: { interface: {}, persisted: true, ncid: 'n-old' }, true: { interface: {}, candidate: true, ncid: 'n-new' } };
        ncm.tryApplyConfig = async (config, dryRun) => {
          (dryRun ? dryRuns : applied).push(JSON.parse(JSON.stringify(config)));
          return [];
        };
      });

      afterEach(() => {
        records.length = 0;
      });

      it('should do nothing without a pending transaction', async () => {
        expect(await txn.recover(active)).to.equal(false);
        records.push({ transID: 't0', state: 'committed', reason: 'commit' });
        expect(await txn.recover(active)).to.equal(false);
        expect(applied).to.have.length(0);
        expect(dryRuns).to.have.length(0);
        expect(records).to.have.length(1);
      });

      it('should record a commit that landed before the restart', async () => {
        records.push(pending());
        store[false].ncid = 'n-new';
        expect(await txn.recover(active)).to.equal(false);
        expect(last()).to.include({ state: 'committed', reason: 'commit' });
        expect(applied).to.have.length(0);
      });

      it('should dry-run the candidate after a reboot and end the transaction once the boot has applied', async () => {
        records.push(pending({ bootId: 'boot-0' }));
        expect(await txn.recover(active)).to.equal(true);
        expect(last()).to.include({ transID: 't1', state: 'pending' }, 'not reverted before the boot applies');
        expect(dryRuns).to.deep.equal([{ interface: {}, candidate: true, ncid: 'n-new' }]);
        expect(applied).to.have.length(0);
        expect(prepared).to.equal(0);
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([200]);
        expect(applied).to.deep.equal([{ interface: {}, persisted: true, ncid: 'n-old' }]);
        expect(last()).to.deep.include({ transID: 't1', state: 'reverted', reason: 'reboot', errors: [] });
        await txn.bootApplied(active, []);
        expect(records.filter(r => r.reason === 'reboot')).to.have.length(1, 'only the boot apply ends it');
      });

      it('should retry a reboot whose boot apply or services fail, as the other rollbacks do', async () => {
        records.push(pending({ bootId: 'boot-0' }));
        expect(await txn.recover(active)).to.equal(true);
        await txn.bootApplied(active, ['wan failed']);
        expect(markedAll).to.equal(1);
        expect(applied).to.deep.equal([active], 'the rebuild applies the persisted config once more');
        expect(last()).to.deep.include({ state: 'reverted', reason: 'reboot', errors: [] });
        records.push(pending({ bootId: 'boot-0' }));
        expect(await txn.recover(active)).to.equal(true);
        serviceResults = [['service firerouter_dhcp is failed'], ['service firerouter_dhcp is failed']];
        await txn.bootApplied(active, []);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'reboot', errors: ['service firerouter_dhcp is failed'] });
      });

      it('should let a new transaction replace one cut off by a reboot', async () => {
        records.push(pending({ bootId: 'boot-0' }));
        expect(await txn.recover(active)).to.equal(true);
        ncm.tryApplyConfig = async (config) => { applied.push(config); return []; };
        expect((await append({ transID: 't2' })).statusCalls).to.deep.equal([200]);
        await txn.bootApplied(active, []);
        expect(last()).to.include({ transID: 't2', state: 'pending' });
        expect((await post({ transactionOp: 'commit', transID: 't2' })).statusCalls).to.deep.equal([200]);
      });

      it('should dry-run the candidate, prepare and apply the persisted config after a restart in the same boot', async () => {
        records.push(pending());
        const order = [];
        ns.prepareEnvironment = async () => { order.push('prepare'); };
        const tryApply = ncm.tryApplyConfig;
        ncm.tryApplyConfig = async (config, dryRun, rollback) => {
          order.push(`${dryRun ? 'dry run' : 'apply'} ${config.ncid} rollback=${rollback}`);
          return tryApply(config, dryRun);
        };
        txn._markPrepared = async () => { order.push('mark prepared'); };
        pl.markAllForRebuild = () => { order.push('mark all'); };
        expect(await txn.recover(active)).to.equal(true);
        expect(order).to.deep.equal(['dry run n-new rollback=false', 'prepare', 'mark prepared', 'apply n-old rollback=false']);
        expect(dryRuns).to.deep.equal([{ interface: {}, candidate: true, ncid: 'n-new' }]);
        expect(applied).to.deep.equal([active]);
        expect(last()).to.deep.include({ transID: 't1', state: 'reverted', reason: 'restart', errors: [] });
        expect(txn.isOpen()).to.equal(false);
        expect(txn.revertedAtStart).to.equal(true, 'FireMain is told again once the API listens');
      });

      it('should not mark the environment prepared when preparing it fails', async () => {
        records.push(pending());
        let marked = 0;
        txn._markPrepared = async () => { marked++; };
        ns.prepareEnvironment = async () => { throw new Error('prepare failed'); };
        expect(await txn.recover(active)).to.equal(true);
        expect(marked).to.equal(0);
        expect(applied).to.deep.equal([active]);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'restart', errors: ['network environment is not prepared: prepare failed'] });
      });

      it('should record a restart revert that fails after the retry', async () => {
        records.push(pending());
        ncm.tryApplyConfig = async (config, dryRun) => {
          (dryRun ? dryRuns : applied).push(config);
          return dryRun ? [] : ['wan failed'];
        };
        expect(await txn.recover(active)).to.equal(true);
        expect(applied).to.have.length(2);
        expect(markedAll).to.equal(1, 'for the retry');
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'restart', errors: ['wan failed'] });
      });
    });
  });
});
