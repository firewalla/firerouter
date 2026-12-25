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
      'saveConfig', 'getActiveConfig'];
    const originals = {};
    let validateCalls;

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
      validateCalls = [];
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

    it('should not validate the persisted config of a revert as incoming', async () => {
      let res = await post('/set', { interface: {}, transactionOp: 'append', transID: 't1' });
      expect(res.statusCalls).to.deep.equal([200]);
      res = await post('/set', { transactionOp: 'revert', transID: 't1' });
      expect(res.statusCalls).to.deep.equal([200]);
      expect(validateCalls).to.deep.equal([{ incoming: true }, { incoming: false }]);
    });

    it('should not validate the saved config of apply_current_config as incoming', async () => {
      const res = await post('/apply_current_config', {});
      expect(res.statusCalls).to.deep.equal([200]);
      expect(validateCalls).to.have.length(1);
      expect(validateCalls[0]).to.not.exist;
    });
  });

  describe('presharedKeys dropped by an older app', function() {
    const methods = ['acquireConfigRWLock', 'validateConfig', 'validateNcidOrReqId', 'tryApplyConfig',
      'saveConfig', 'getActiveConfig'];
    const originals = {};
    let active, applied, saved;

    // each peer is [publicKey, presharedKey]
    const withPeers = (peers, app, type = 'wireguard', intf = 'wg0') => ({
      interface: { [type]: { [intf]: { peers: peers.map(([publicKey, presharedKey]) =>
        Object.assign({ publicKey, allowedIPs: ['10.0.0.2/32'] }, presharedKey && { presharedKey })) } } },
      ...(app && { app })
    });
    const ios = (version) => ({ platform: 'ios', version });

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
      applied = saved = undefined;
      active = withPeers([['A', 'keyA'], ['B']]);
      ncm.acquireConfigRWLock = async (callback) => callback();
      ncm.validateConfig = async () => [];
      ncm.validateNcidOrReqId = async () => [];
      ncm.tryApplyConfig = async (config) => { applied = JSON.parse(JSON.stringify(config)); return []; };
      ncm.saveConfig = async (config) => { saved = JSON.parse(JSON.stringify(config)); };
      ncm.getActiveConfig = async () => active;
    });

    afterEach(() => {
      for (const m of methods)
        ncm[m] = originals[m];
    });

    const set = async (config) => {
      const res = createResponse();
      await getHandler('/set')({ body: config, url: '/set' }, res, () => {});
      expect(res.statusCalls).to.deep.equal([200]);
      expect(applied.interface).to.deep.equal(saved.interface);
      return saved;
    };

    for (const app of [ios('1.70 (12)'), ios('1.9 (3)'), { platform: 'android', version: '1.70 (21)' }]) {
      it(`should put them back for ${app.platform} ${app.version}`, async () => {
        const { interface: intf } = await set(withPeers([['A'], ['B']], app));
        expect(intf).to.deep.equal(active.interface);
      });
    }

    it('should put them back for amneziawg', async () => {
      active = withPeers([['A', 'keyA']], undefined, 'amneziawg', 'awg0');
      const { interface: intf } = await set(withPeers([['A']], ios('1.70 (12)'), 'amneziawg', 'awg0'));
      expect(intf).to.deep.equal(active.interface);
    });

    for (const app of [ios('1.71 (41)'), ios('1.100 (1)'), ios('2.0 (1)'), { platform: 'android', version: '1.71 (23)' },
      { platform: 'web', version: '1.70' }, {}, undefined]) {
      it(`should leave a key turned off by ${JSON.stringify(app)}`, async () => {
        const { interface: intf } = await set(withPeers([['A'], ['B']], app));
        expect(intf.wireguard.wg0.peers[0]).to.not.have.property('presharedKey');
      });
    }

    it('should leave a key cleared with null', async () => {
      const config = withPeers([['A']], ios('1.70 (12)'));
      config.interface.wireguard.wg0.peers[0].presharedKey = null;
      expect((await set(config)).interface.wireguard.wg0.peers[0].presharedKey).to.equal(null);
    });

    it('should not bring back a removed peer, nor give a key to a new one', async () => {
      const { interface: intf } = await set(withPeers([['B'], ['C']], ios('1.70 (12)')));
      expect(intf).to.deep.equal(withPeers([['B'], ['C']]).interface);
    });

    it('should not take a key from another interface', async () => {
      const { interface: intf } = await set(withPeers([['A']], ios('1.70 (12)'), 'wireguard', 'wg1'));
      expect(intf).to.deep.equal(withPeers([['A']], undefined, 'wireguard', 'wg1').interface);
    });

    it('should accept configs without VPN servers or peers', async () => {
      for (const interfaces of [{}, { wireguard: {} }, { wireguard: { wg0: {} } }]) {
        expect((await set({ interface: interfaces, app: ios('1.70 (12)') })).interface).to.deep.equal(interfaces);
      }
      active = null;
      const config = withPeers([['A']], ios('1.70 (12)'));
      expect((await set(config)).interface).to.deep.equal(withPeers([['A']]).interface);
    });
  });

  describe('transactionTimeout', function() {
    const methods = ['acquireConfigRWLock', 'validateConfig', 'validateNcidOrReqId', 'tryApplyConfig',
      'saveConfig', 'getActiveConfig'];
    const originals = {};
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    let timers, callbacks, validated, applied, saved, store, lockTail;

    beforeEach(() => {
      for (const m of methods)
        originals[m] = ncm[m];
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
  });
});
