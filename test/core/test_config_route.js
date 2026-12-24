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
      'saveConfig', 'getActiveConfig', 'saveTransactionRecord', 'saveTransactionJournal', 'saveRedisToDisk'];
    const plMethods = ['publishChangeApplied', 'publishIfaceChangeApplied'];
    const originals = {};
    const originalBootId = txn._bootId;
    const originalWait = serviceStatus.waitUntilOk;
    let validateCalls;

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
      for (const m of plMethods)
        originals[m] = pl[m];
      validateCalls = [];
      ncm.saveTransactionRecord = async () => {};
      ncm.saveTransactionJournal = async () => {};
      ncm.saveRedisToDisk = async () => {};
      pl.publishChangeApplied = async () => {};
      pl.publishIfaceChangeApplied = async () => {};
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
      for (const m of plMethods)
        pl[m] = originals[m];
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
      'saveConfig', 'getActiveConfig', 'saveTransactionRecord', 'getTransactionRecord', 'saveTransactionJournal',
      'getTransactionJournal', 'saveRedisToDisk'];
    const plMethods = ['publishChangeApplied', 'publishIfaceChangeApplied'];
    const originals = {};
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const originalBootId = txn._bootId;
    const originalDelay = util.delay;
    const originalMarkAll = pl.markAllForRebuild;
    const originalWait = serviceStatus.waitUntilOk;
    const originalPrepare = ns.prepareEnvironment;
    const originalMarkPrepared = txn._markPrepared;
    let timers, callbacks, validated, applied, saved, store, lockTail, records, delays, markedAll, serviceResults, prepared,
      journals, journal, published, disk, diskSaves, diskError;
    const clone = (o) => JSON.parse(JSON.stringify(o));

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
      for (const m of plMethods)
        originals[m] = pl[m];
      journals = [];
      journal = null;
      published = 0;
      ncm.saveTransactionJournal = async (j) => { journals.push(clone(j)); journal = clone(j); };
      ncm.getTransactionJournal = async () => journal ? clone(journal) : null;
      // redis in memory is store, on disk is disk: a completed save copies one to the other
      disk = null;
      diskSaves = [];
      diskError = null;
      ncm.saveRedisToDisk = async () => {
        diskSaves.push(applied.length);
        if (diskError)
          throw new Error(diskError);
        disk = clone(store);
      };
      pl.publishChangeApplied = async () => { published++; };
      pl.publishIfaceChangeApplied = async () => {};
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
      // each case sets its own tryApplyConfig; an apply asking for a full rebuild is counted in markedAll
      let tryApplyImpl = null;
      Object.defineProperty(ncm, 'tryApplyConfig', { configurable: true, enumerable: true,
        get: () => { const impl = tryApplyImpl; return async (...args) => { if (args[3]) markedAll++; return impl(...args); }; },
        set: (fn) => { tryApplyImpl = fn; } });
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
      txn._setBootRevert(false);
      ncm.tryApplyConfig = async () => [];
      await post({ transactionOp: 'revert', transID: 't1' });
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      delete ncm.tryApplyConfig;
      for (const m of methods)
        ncm[m] = originals[m];
      for (const m of plMethods)
        pl[m] = originals[m];
      txn._bootId = originalBootId;
      util.delay = originalDelay;
      pl.markAllForRebuild = originalMarkAll;
      txn.revertedAtStart = false;
      serviceStatus.waitUntilOk = originalWait;
      ns.prepareEnvironment = originalPrepare;
      txn._markPrepared = originalMarkPrepared;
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

    it('should journal the candidate before applying an append, and show it only once it runs', async () => {
      let beforeApply = null;
      ncm.tryApplyConfig = async (config) => {
        beforeApply = { saved: saved.slice(), records: records.slice(), journals: journals.slice() };
        applied.push(config);
        return [];
      };
      const before = Date.now();
      const res = await append({ transactionTimeout: 30 });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(beforeApply.journals).to.have.length(1);
      expect(beforeApply.journals[0]).to.include({ transID: 't1', bootId: 'boot-1', applied: null });
      expect(beforeApply.journals[0].staged.ncid).to.equal(res.jsonCalls[0].ncid);
      expect(beforeApply.records[0]).to.include({ transID: 't1', state: 'pending', bootId: 'boot-1' });
      expect(beforeApply.saved).to.have.length(0, '/active does not show the candidate before it runs');
      expect(saved).to.have.length(1);
      expect(saved[0]).to.deep.include({ inTransaction: true });
      expect(journal.applied.ncid).to.equal(res.jsonCalls[0].ncid);
      expect(journal.staged).to.equal(null);
      expect(last().deadline).to.be.within(before + 30000, Date.now() + 30000);
    });

    const active = async () => {
      const res = createResponse();
      const layer = configRouter.stack.find((entry) => entry.route && entry.route.path === '/active');
      await layer.route.stack[layer.route.stack.length - 1].handle({ url: '/active' }, res, () => {});
      return res.jsonCalls[0];
    };

    it('should keep the applied candidate while an extension applies, and journal both', async () => {
      expect((await append({ first: 1 })).statusCalls).to.deep.equal([200]);
      let activeDuringApply = null;
      let journalDuringApply = null;
      ncm.tryApplyConfig = async (config) => {
        activeDuringApply = await active();
        journalDuringApply = clone(journal);
        applied.push(config);
        return [];
      };
      expect((await append({ second: 1 })).statusCalls).to.deep.equal([200]);
      expect(activeDuringApply).to.include({ first: 1 }, '/active shows the candidate that runs, not the one staged');
      expect(journalDuringApply.applied).to.include({ first: 1 });
      expect(journalDuringApply.staged).to.include({ second: 1 });
      expect(await active()).to.include({ second: 1 });
      expect(journal.staged).to.equal(null);
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect(journal.outcome).to.deep.equal(last(), 'the outcome replaces the transaction in the journal');
      expect(journal.committed).to.include({ second: 1 });
      expect(journal.target).to.include({ persisted: true });
    });

    it('should show the persisted config and tell FireMain once a rollback has applied it', async () => {
      expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
      let openWhileVerifying = null;
      serviceStatus.waitUntilOk = async () => { openWhileVerifying = txn.isOpen(); return []; };
      await callbacks[0]();
      expect(openWhileVerifying).to.equal(false, '/active shows the persisted config from the apply on');
      expect(published).to.equal(1);
      expect(await active()).to.include({ persisted: true });
      expect((await append({})).statusCalls).to.deep.equal([200]);
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect(published).to.equal(1, 'a commit changes nothing on the network');
    });

    it('should wait for redis to save to disk before the first apply and after a commit, not before an extension', async () => {
      let journalsAtFirstSave = null;
      ncm.saveRedisToDisk = async () => { diskSaves.push(applied.length); journalsAtFirstSave = journalsAtFirstSave || journals.length; };
      expect((await append({ first: 1 })).statusCalls).to.deep.equal([200]);
      expect(diskSaves).to.deep.equal([0], 'saved before anything is applied');
      expect(journalsAtFirstSave).to.equal(0, 'before the journal');
      expect((await append({ second: 1 })).statusCalls).to.deep.equal([200]);
      expect(diskSaves).to.deep.equal([0], 'the target is on disk already');
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect(diskSaves).to.deep.equal([0, 2]);
      expect(last()).to.not.have.property('errors');
    });

    it('should refuse an append when redis cannot save to disk, applying nothing', async () => {
      diskError = 'redis save to disk did not finish in 15 seconds';
      const res = await append({});
      expect(res.statusCalls).to.deep.equal([500]);
      expect(res.jsonCalls[0].errors[0]).to.equal('the saved config could not be made durable before the transaction, nothing is applied: redis save to disk did not finish in 15 seconds');
      expect(applied).to.have.length(0);
      expect(journals).to.have.length(0);
      expect(txn.isOpen()).to.equal(false);
    });

    it('should record a commit whose save to disk failed, the journal keeping the committed config', async () => {
      expect((await append({ second: 1 })).statusCalls).to.deep.equal([200]);
      diskError = 'redis save to disk failed';
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect(last()).to.deep.include({ state: 'committed', errors: ['the committed config is not on disk yet, the journal keeps it: redis save to disk failed'] });
      expect(journal.committed).to.include({ second: 1 });
    });

    it('should not acknowledge a commit that reached no disk, neither the journal nor redis', async () => {
      expect((await append({ second: 1 })).statusCalls).to.deep.equal([200]);
      diskError = 'redis save to disk failed';
      ncm.saveTransactionJournal = async () => { throw new Error('ENOSPC'); };
      const res = await commit();
      expect(res.statusCalls).to.deep.equal([500]);
      expect(res.jsonCalls[0].errors).to.deep.equal(['the commit is not on disk, a power cut would lose it: redis save to disk failed']);
      expect(last()).to.deep.include({ state: 'committed', errors: ['the commit is not on disk, a power cut would lose it: redis save to disk failed'] });
    });

    // a power cut leaves redis with what it last saved to disk, the journal is synced on every write
    const powerCut = () => { store = clone(disk); };

    it('should keep a commit made right after an ordinary save through a power cut', async () => {
      disk = clone(store);
      // an ordinary save, which redis writes to disk only seconds later
      expect((await post({ interface: {}, persisted: true, saved: 'app' })).statusCalls).to.deep.equal([200]);
      expect(disk).to.not.deep.include({ false: { interface: {}, persisted: true, saved: 'app' } });
      expect((await append({ candidate: 1 })).statusCalls).to.deep.equal([200]);
      expect(disk[false]).to.include({ saved: 'app' }, 'the config to roll back to is on disk before the apply');
      expect((await commit()).statusCalls).to.deep.equal([200]);
      powerCut();
      await txn.restorePersisted();
      expect(store[false]).to.include({ candidate: 1 });
    });

    it('should put a commit whose save to disk failed back from the journal after a power cut', async () => {
      disk = clone(store);
      expect((await post({ interface: {}, persisted: true, saved: 'app' })).statusCalls).to.deep.equal([200]);
      expect((await append({ candidate: 1 })).statusCalls).to.deep.equal([200]);
      diskError = 'redis save to disk failed';
      expect((await commit()).statusCalls).to.deep.equal([200]);
      powerCut();
      expect(store[false]).to.include({ saved: 'app' });
      await txn.restorePersisted();
      expect(store[false]).to.include({ candidate: 1 });
    });

    it('should count a bridge member left out of its bridge as a failed rollback, and leave AP interfaces to hostapd', async () => {
      store[false] = { interface: { bridge: { br0: { enabled: true, intf: ['eth1', 'eth2', 'eth9', 'wlan0'] }, br5: { enabled: false, intf: ['eth5'] } } },
        hostapd: { wlan0: {} }, persisted: true };
      const originalBridgeOf = txn._bridgeOf;
      const masters = [{ eth1: 'br0', eth2: null, eth9: undefined, wlan0: null, eth5: null }, { eth1: 'br0', eth2: 'br0', eth9: undefined, wlan0: null, eth5: null }];
      // a VLAN member FireRouter creates must exist, an absent physical port may be hotplug
      store[false].interface.vlan = { 'eth1.5': { enabled: true, intf: 'eth1', vid: 5 } };
      store[false].interface.bridge.br0.intf.push('eth1.5');
      masters[0]['eth1.5'] = undefined;
      masters[1]['eth1.5'] = 'br0';
      let round = -1;
      ncm.tryApplyConfig = async (config) => { applied.push(config); round++; return []; };
      txn._bridgeOf = async (intf) => masters[Math.min(round, 1)][intf];
      try {
        expect((await append({ transactionTimeout: 30 })).statusCalls).to.deep.equal([200]);
        round = -1;
        await callbacks[0]();
        expect(markedAll).to.equal(1, 'eth2 outside br0 sent the rollback to its retry');
        expect(last()).to.deep.include({ state: 'reverted', reason: 'timeout', errors: [] });
        expect(await txn._checkBridges(store[false])).to.deep.equal([]);
        round = 0;
        expect(await txn._checkBridges(store[false])).to.deep.equal(['bridge br0 lacks its member eth2', 'bridge br0 lacks its member eth1.5']);
      } finally {
        txn._bridgeOf = originalBridgeOf;
      }
    });

    it('should journal the committed config before redis saves it', async () => {
      expect((await append({ second: 1 })).statusCalls).to.deep.equal([200]);
      const saveConfig = ncm.saveConfig;
      let journalAtSave = null;
      ncm.saveConfig = async (config, inTransaction) => {
        if (!inTransaction)
          journalAtSave = clone(journal);
        return saveConfig(config, inTransaction);
      };
      expect((await commit()).statusCalls).to.deep.equal([200]);
      expect(journalAtSave.outcome).to.include({ state: 'committed' });
      expect(journalAtSave.committed).to.include({ second: 1 });
    });

    it('should report the rollback that failed after the transaction could not be opened', async () => {
      const saveJournal = ncm.saveTransactionJournal;
      let journalWrites = 0;
      ncm.saveTransactionJournal = async (j) => {
        if (++journalWrites === 2)
          throw new Error('no space left');
        return saveJournal(j);
      };
      ncm.tryApplyConfig = async (config) => { applied.push(config); return config.persisted ? ['dhcp conf not written'] : []; };
      const res = await append({ transactionTimeout: 30 });
      expect(res.statusCalls).to.deep.equal([500]);
      expect(res.jsonCalls[0].errors).to.deep.equal(['config change transaction could not be opened and failed to roll back: no space left',
        'dhcp conf not written']);
      expect(last()).to.deep.include({ state: 'revert_failed', reason: 'apply_failed' });
    });

    it('should roll back a candidate whose transaction cannot be opened after it applied', async () => {
      const saveJournal = ncm.saveTransactionJournal;
      let journalWrites = 0;
      ncm.saveTransactionJournal = async (j) => {
        if (++journalWrites === 2)
          throw new Error('no space left');
        return saveJournal(j);
      };
      const res = await append({ transactionTimeout: 30 });
      expect(res.statusCalls).to.deep.equal([500]);
      expect(res.jsonCalls[0].errors[0]).to.match(/could not be opened and is rolled back: no space left/);
      expect(applied[applied.length - 1]).to.deep.equal({ interface: {}, persisted: true });
      expect(last()).to.deep.include({ state: 'reverted', reason: 'apply_failed' });
      expect(txn.isOpen()).to.equal(false);
    });

    it('should run work deferred during a transaction once it ends', async () => {
      expect((await append({})).statusCalls).to.deep.equal([200]);
      let runs = 0;
      txn.deferUntilEnd('k', async () => { runs++; });
      txn.deferUntilEnd('k', async () => { runs++; });
      await new Promise((resolve) => setImmediate(resolve));
      expect(runs).to.equal(0);
      expect((await commit()).statusCalls).to.deep.equal([200]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(runs).to.equal(1, 'once per key');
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
      const activeConfig = { interface: {}, persisted: true, ncid: 'n-old' };
      const cand = { interface: {}, candidate: true, ncid: 'n-new' };
      const cut = (extra) => { journal = Object.assign({ transID: 't1', bootId: 'boot-1', applied: null, staged: clone(cand) }, extra); records.push(pending({ bootId: (extra || {}).bootId || 'boot-1' })); };
      let dryRuns;

      beforeEach(() => {
        dryRuns = [];
        store = { false: { interface: {}, persisted: true, ncid: 'n-old' }, true: null };
        ncm.tryApplyConfig = async (config, dryRun) => {
          (dryRun ? dryRuns : applied).push(clone(config));
          return [];
        };
      });

      afterEach(() => {
        records.length = 0;
      });

      it('should do nothing without a journal', async () => {
        expect(await txn.recover(activeConfig)).to.equal(false);
        records.push({ transID: 't0', state: 'committed', reason: 'commit' });
        expect(await txn.recover(activeConfig)).to.equal(false);
        expect(applied).to.have.length(0);
        expect(dryRuns).to.have.length(0);
        expect(records).to.have.length(1);
      });

      it('should close a pending record without a journal, nothing was applied yet', async () => {
        records.push(pending());
        expect(await txn.recover(activeConfig)).to.equal(false);
        expect(last()).to.deep.include({ state: 'reverted', reason: 'restart', errors: [] });
        expect(applied).to.have.length(0);
      });

      it('should record a commit that landed before the restart', async () => {
        cut({ applied: clone(cand), staged: null });
        store[false].ncid = 'n-new';
        expect(await txn.recover(activeConfig)).to.equal(false);
        expect(last()).to.include({ state: 'committed', reason: 'commit' });
        expect(applied).to.have.length(0);
        expect(journal.outcome).to.include({ state: 'committed' });
      });

      const first = { interface: { bridge: { br0: { a: 1 }, br9: { b: 1 } }, vlan: { 'eth1.5': { enabled: true } } }, nat: { n1: {} }, ncid: 'n-1' };
      const second = { interface: { bridge: { br0: { a: 2 } }, vlan: { 'eth1.5': { enabled: false } } }, nat: { n2: {} }, ncid: 'n-2' };

      it('should remove what each candidate of an extension cut off during its apply left live, the way each set it up', async () => {
        cut({ applied: first, staged: second });
        const order = [];
        ncm.tryApplyConfig = async (config, dryRun, rollback) => {
          order.push(`${dryRun ? 'dry run' : 'apply'} ${config.ncid}`);
          (dryRun ? dryRuns : applied).push(clone(config));
          return [];
        };
        ns.prepareEnvironment = async () => { order.push('prepare'); };
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(order).to.deep.equal(['prepare', 'dry run n-1', 'apply n-old', 'dry run n-2', 'apply n-old'],
          'prepared before the first cleanup apply fills the NAT cache it would then empty');
        expect(last()).to.deep.include({ state: 'reverted', reason: 'restart' });
      });

      it('should seed the plugins from both candidates after a reboot, for the files they leave', async () => {
        cut({ applied: first, staged: second, bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(dryRuns).to.deep.equal([{ interface: { bridge: { br0: { a: 2 }, br9: { b: 1 } }, vlan: { 'eth1.5': { enabled: false } } },
          nat: { n1: {}, n2: {} }, ncid: 'n-2' }]);
        expect(applied).to.have.length(0);
      });

      it('should put back the newer outcome when a client reused its transID, even after the clock stepped back', async () => {
        txn.seq = 0;
        journal = { transID: 't1', seq: 3, outcome: { transID: 't1', seq: 3, state: 'reverted', reason: 'revert', endedAt: 10 } };
        records.push({ transID: 't1', seq: 2, state: 'committed', reason: 'commit', endedAt: 20, errors: [] });
        expect(await txn.recover(activeConfig)).to.equal(false);
        expect(last()).to.include({ state: 'reverted', seq: 3 });
        records.length = 0;
        expect((await append({ transID: 't1' })).statusCalls).to.deep.equal([200]);
        expect(last()).to.include({ seq: 4 }, 'the next attempt follows both');
      });

      it('should put the outcome kept in the journal back into redis', async () => {
        journal = { transID: 't1', outcome: { transID: 't1', state: 'revert_failed', reason: 'timeout', errors: ['x'] } };
        records.push(pending());
        expect(await txn.recover(activeConfig)).to.equal(false);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'timeout' });
        expect(applied).to.have.length(0);
        const count = records.length;
        expect(await txn.recover(activeConfig)).to.equal(false);
        expect(records).to.have.length(count, 'written once');
      });

      it('should dry-run the candidate after a reboot and end the transaction once the boot has applied', async () => {
        cut({ bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(last()).to.include({ transID: 't1', state: 'pending' }, 'not reverted before the boot applies');
        expect(dryRuns).to.deep.equal([cand]);
        expect(applied).to.have.length(0);
        expect(prepared).to.equal(0);
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([200]);
        expect(applied).to.deep.equal([activeConfig]);
        expect(last()).to.deep.include({ transID: 't1', state: 'reverted', reason: 'reboot', errors: [] });
        expect(await txn.bootApplied(activeConfig, [])).to.deep.equal([]);
        expect(records.filter(r => r.reason === 'reboot')).to.have.length(1, 'only the boot apply ends it');
      });

      it('should check the bridges on the first apply after a reboot, retrying when a member is left out', async () => {
        cut({ bootId: 'boot-0' });
        store[false] = { interface: { bridge: { br0: { enabled: true, intf: ['eth1', 'eth2'] } } }, persisted: true, ncid: 'n-old' };
        expect(await txn.recover(store[false])).to.equal(true);
        const originalBridgeOf = txn._bridgeOf;
        let round = 0;
        ncm.tryApplyConfig = async (config, dryRun) => { if (!dryRun) { applied.push(clone(config)); round++; } return []; };
        txn._bridgeOf = async (intf) => intf === 'eth2' && round < 2 ? null : 'br0';
        try {
          const res = createResponse();
          await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
          expect(res.statusCalls).to.deep.equal([200]);
          expect(markedAll).to.equal(1, 'eth2 outside br0 sent the rollback to its retry');
          expect(last()).to.deep.include({ state: 'reverted', reason: 'reboot', errors: [] });
        } finally {
          txn._bridgeOf = originalBridgeOf;
        }
      });

      it('should answer the boot with the checked rollback, so a first apply its retry repairs keeps the boot going', async () => {
        cut({ bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        const rollbacks = [];
        const results = [['wan not ready'], []];
        ncm.tryApplyConfig = async (config, dryRun, rollback) => { rollbacks.push(rollback); applied.push(clone(config)); return results.shift(); };
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([200]);
        expect(rollbacks).to.deep.equal([false, false], 'the first apply runs without its own rollback, the transaction retries it');
        expect(markedAll).to.equal(1);
        expect(last()).to.deep.include({ state: 'reverted', reason: 'reboot', errors: [] });
      });

      it('should keep the boot going when only the services fail after a reboot rollback, with the failure recorded', async () => {
        cut({ bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        serviceResults = [['service firerouter_hostapd@wlan0 is inactive'], ['service firerouter_hostapd@wlan0 is inactive']];
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([200]);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'reboot', errors: ['service firerouter_hostapd@wlan0 is inactive'] });
      });

      it('should answer the boot with the errors of a reboot rollback whose apply still fails after its retry', async () => {
        cut({ bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        ncm.tryApplyConfig = async (config) => { applied.push(config); return ['wan failed']; };
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([400]);
        expect(res.jsonCalls[0].errors).to.deep.equal(['wan failed']);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'reboot', errors: ['wan failed'] });
      });

      it('should hold a new append until the boot has rolled back the transaction a reboot cut off', async () => {
        cut({ bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        ncm.tryApplyConfig = async (config) => { applied.push(clone(config)); return []; };
        let appended = null;
        const pendingAppend = append({ transID: 't2' }).then((res) => { appended = res; });
        await new Promise((resolve) => setImmediate(resolve));
        expect(appended).to.equal(null, 'the append waits');
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([200]);
        await pendingAppend;
        expect(appended.statusCalls).to.deep.equal([200]);
        expect(records.find(r => r.transID === 't1' && r.reason === 'reboot')).to.include({ state: 'reverted' });
        expect(last()).to.include({ transID: 't2', state: 'pending' });
        expect((await post({ transactionOp: 'commit', transID: 't2' })).statusCalls).to.deep.equal([200]);
      });

      it('should end a reboot-cut transaction when the boot cannot prepare the environment, after one more try', async () => {
        cut({ bootId: 'boot-0' });
        expect(await txn.recover(activeConfig)).to.equal(true);
        let attempts = 0;
        ns.prepareEnvironment = async () => { attempts++; throw new Error('timeout'); };
        const res = createResponse();
        await getHandler('/prepare_env')({ body: {}, url: '/prepare_env' }, res, () => {});
        expect(res.statusCalls).to.deep.equal([500]);
        expect(attempts).to.equal(2);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'reboot', errors: ['network environment is not prepared: timeout'] });
        expect(txn.isBootRevert()).to.equal(false, 'writes no longer wait');
      });

      it('should not retry a preparation the boot would stop waiting for, and apply the rollback itself after a late one', async () => {
        const monotonicMs = util.monotonicMs;
        let now = 0;
        util.monotonicMs = () => now;
        try {
          cut({ bootId: 'boot-0' });
          expect(await txn.recover(activeConfig)).to.equal(true);
          let attempts = 0;
          ns.prepareEnvironment = async () => { attempts++; now += 40000; throw new Error('slow'); };
          let res = createResponse();
          await getHandler('/prepare_env')({ body: {}, url: '/prepare_env' }, res, () => {});
          expect(attempts).to.equal(1, 'no retry the boot would not wait for');
          expect(last()).to.deep.include({ state: 'revert_failed', reason: 'reboot', errors: ['network environment is not prepared: slow'] });
          cut({ bootId: 'boot-0' });
          expect(await txn.recover(activeConfig)).to.equal(true);
          ns.prepareEnvironment = async () => { now += 61000; };
          let marked = 0;
          txn._markPrepared = async () => { marked++; };
          applied.length = 0;
          res = createResponse();
          await getHandler('/prepare_env')({ body: {}, url: '/prepare_env' }, res, () => {});
          expect(res.statusCalls).to.deep.equal([200]);
          expect(marked).to.equal(1, 'a later init_network_config does not prepare again');
          expect(applied).to.deep.equal([activeConfig], 'fireboot skips apply_current_config, so the rollback applies itself');
          expect(last()).to.deep.include({ state: 'reverted', reason: 'reboot', errors: [] });
          expect(txn.isBootRevert()).to.equal(false);
        } finally {
          util.monotonicMs = monotonicMs;
        }
      });

      it('should rebuild the pending record from the journal when redis holds an earlier attempt with the same transID', async () => {
        journal = { transID: 't1', seq: 7, since: 5, bootId: 'boot-0', applied: null, staged: clone(cand) };
        records.push({ transID: 't1', seq: 6, state: 'committed', reason: 'commit', endedAt: 4, errors: [] });
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(last()).to.deep.equal({ transID: 't1', seq: 7, state: 'pending', since: 5, bootId: 'boot-0' });
        const res = createResponse();
        await getHandler('/apply_current_config')({ body: {}, url: '/apply_current_config' }, res, () => {});
        expect(last()).to.deep.include({ transID: 't1', seq: 7, state: 'reverted', reason: 'reboot' });
      });

      it('should retry the cleanup of the first candidate, and report it when it keeps failing', async () => {
        cut({ applied: first, staged: second });
        let cleanupAttempts = 0;
        ncm.tryApplyConfig = async (config, dryRun) => {
          (dryRun ? dryRuns : applied).push(clone(config));
          if (!dryRun && applied.length <= 2)
            return [++cleanupAttempts && 'vlan busy'];
          return [];
        };
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(dryRuns.map(c => c.ncid)).to.deep.equal(['n-1', 'n-1', 'n-2'], 'the first candidate seeded again for the retry');
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'restart', errors: ['first candidate not removed: vlan busy'] });
      });

      it('should keep a saved config that differs from the pending target, as a release without the journal saved it', async () => {
        cut({ target: { interface: {}, persisted: true, ncid: 'n-old' } });
        store[false] = { interface: {}, downgraded: true, ncid: 'n-older-release' };
        const savedCount = saved.length;
        await txn.restorePersisted();
        expect(saved).to.have.length(savedCount);
        expect(store[false]).to.include({ downgraded: true });
      });

      it('should put back a committed config that redis lost, and leave a later save alone', async () => {
        journal = { transID: 't1', outcome: { transID: 't1', state: 'committed', reason: 'commit' },
          committed: clone(cand), target: { interface: {}, persisted: true, ncid: 'n-old' } };
        await txn.restorePersisted();
        expect(store[false]).to.deep.equal(cand);
        store[false] = { interface: {}, later: true, ncid: 'n-later' };
        await txn.restorePersisted();
        expect(store[false]).to.include({ later: true });
      });

      it('should dry-run the candidate, prepare and apply the persisted config after a restart in the same boot', async () => {
        cut();
        const order = [];
        ns.prepareEnvironment = async () => { order.push('prepare'); };
        const tryApply = ncm.tryApplyConfig;
        ncm.tryApplyConfig = async (config, dryRun, rollback) => {
          order.push(`${dryRun ? 'dry run' : 'apply'} ${config.ncid} rollback=${rollback}`);
          return tryApply(config, dryRun);
        };
        txn._markPrepared = async () => { order.push('mark prepared'); };
        pl.markAllForRebuild = () => { order.push('mark all'); };
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(order).to.deep.equal(['prepare', 'mark prepared', 'dry run n-new rollback=false', 'apply n-old rollback=false'],
          'prepared before any apply fills a plugin cache');
        expect(applied).to.deep.equal([activeConfig]);
        expect(last()).to.deep.include({ transID: 't1', state: 'reverted', reason: 'restart', errors: [] });
        expect(txn.isOpen()).to.equal(false);
        expect(txn.revertedAtStart).to.equal(true, 'FireMain is told again once the API listens');
        expect(journal.outcome).to.deep.include({ state: 'reverted', reason: 'restart' });
      });

      it('should prepare again in the retry when preparing failed', async () => {
        cut();
        let marked = 0;
        txn._markPrepared = async () => { marked++; };
        let attempts = 0;
        ns.prepareEnvironment = async () => { if (++attempts === 1) throw new Error('prepare failed'); };
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(attempts).to.equal(2);
        expect(marked).to.equal(1, 'marked once it is prepared');
        expect(markedAll).to.equal(1);
        expect(last()).to.deep.include({ state: 'reverted', reason: 'restart', errors: [] });
      });

      it('should record a restart revert whose preparation keeps failing', async () => {
        cut();
        let marked = 0;
        txn._markPrepared = async () => { marked++; };
        ns.prepareEnvironment = async () => { throw new Error('prepare failed'); };
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(marked).to.equal(0);
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'restart', errors: ['network environment is not prepared: prepare failed'] });
      });

      it('should record a restart revert that fails after the retry', async () => {
        cut();
        ncm.tryApplyConfig = async (config, dryRun) => {
          (dryRun ? dryRuns : applied).push(config);
          return dryRun ? [] : ['wan failed'];
        };
        expect(await txn.recover(activeConfig)).to.equal(true);
        expect(applied).to.have.length(2);
        expect(markedAll).to.equal(1, 'for the retry');
        expect(last()).to.deep.include({ state: 'revert_failed', reason: 'restart', errors: ['wan failed'] });
      });
    });
  });
});
