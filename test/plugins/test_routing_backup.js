/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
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

'use strict'

// Off-box suite for the global routing plugin. test_routing.js drives real interfaces on a box,
// this one records the route commands instead.

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
// util/routing.js captures exec when it is required, so load it again under the stub with the
// plugin, then drop it so the suites that run later get the real one
const routingPath = require.resolve('../../util/routing.js');
delete require.cache[routingPath];
const RoutingPlugin = stub.load(require.resolve('../../plugins/routing/routing_plugin.js'));
delete require.cache[routingPath];
const pl = require('../../plugins/plugin_loader.js');
const event = require('../../core/event.js');

const GOLDEN = require('./routing_golden.json');

function fakeIntf(name, idx, opts) {
  const o = Object.assign({ready: true, carrier: 1, present: true, ip6: true}, opts);
  return {
    name,
    o,
    networkConfig: {meta: {name: `WAN ${idx}`, uuid: `uuid-${name}`}},
    _publishChangeTo() {},
    async state() {
      return {ip4s: [`10.0.${idx}.2/24`], ip6: o.ip6 ? [`2001:db8:${idx}::2/64`] : null, carrier: o.carrier};
    },
    async getDns4Nameservers() { return [`10.0.${idx}.53`]; },
    async getRoutableDns6Nameservers() { return o.ip6 ? [`2001:db8:${idx}::53`] : []; },
    async isInterfacePresent() { return o.present; },
    isStaticIP() { return o.staticIP === true; },
    async getIPv4Addresses() { return [`10.0.${idx}.2`]; },
    isReady() { return o.ready; },
    isPendingTest() { return o.pendingTest === true; },
  };
}

const origGetPluginInstance = pl.getPluginInstance;
const origScheduleReapply = pl.scheduleReapply;
const origPublishChangeApplied = pl.publishChangeApplied;
const origAcquireApplyLock = pl.acquireApplyLock;
const origIsApplyInProgress = pl.isApplyInProgress;
let reapplies = 0;
let applyLocks = 0;

const LB_BACKUP = {type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}], backup: {viaIntfs: ['wlan0']}};
const LB_TWO_BACKUPS = {type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}], backup: {viaIntfs: ['wlan0', 'wlan1']}};
const PS_BACKUP = {type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], backup: {viaIntfs: ['wlan0']}};
const PS_TWO_BACKUPS = {type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], backup: {viaIntfs: ['wlan0', 'wlan1']}};

// index of the first recorded command containing needle
const at = (needle) => stub.calls.findIndex(c => c.includes(needle));

// wans: [{name, ready, carrier, present, ip6}], in config order
function setup(def, wans, pluginConfig = {smooth_failover: true}) {
  const intfs = {};
  wans.forEach((w, i) => {
    intfs[w.name] = fakeIntf(w.name, i + 1, w);
    stub.outputFor(`ip -4 r show table ${w.name}_default`, `10.0.${i + 1}.1`);
    if (w.ip6 !== false)
      stub.outputFor(`ip -6 r show table ${w.name}_default`, `2001:db8:${i + 1}::1`);
  });
  pl.getPluginInstance = (category, name) => category === 'interface' ? intfs[name] : undefined;
  const plugin = stub.build(RoutingPlugin, 'global', {default: def});
  plugin.init(pluginConfig);
  plugin.published = [];
  plugin.scheduled = [];
  plugin.publishWANConnChange = async (desc) => { plugin.published.push(desc); };
  plugin.processWANConnChange = async () => {};
  plugin.scheduleApplyActiveGlobalDefaultRouting = (desc) => { plugin.scheduled.push(desc); };
  // seed ready/active as the last apply left them: apply() inherits them by seq, or by name for a backup
  const backups = (def.backup && def.backup.viaIntfs) || [];
  // the config before this one, as configure() records it: the same WANs unless a test says otherwise
  plugin._knownWans = wans.map(w => w.name);
  plugin._wanStatus = {};
  wans.forEach((w, seq) => {
    plugin._wanStatus[w.name] = {seq, ready: w.ready !== false, active: w.active === true, backup: backups.includes(w.name)};
  });
  return {plugin, intfs};
}

// lets the enrich-then-publish promise chains settle
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

function connCheck(plugin, intf) {
  plugin.onEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf, failures: []}));
}

describe('Test global routing plugin', function() {
  this.timeout(30000);

  beforeEach(() => {
    stub.reset();
    // the remove loops run until a delete fails
    stub.failOn(' route del ');
    reapplies = 0;
    pl.scheduleReapply = () => { reapplies++; };
    pl.publishChangeApplied = async () => {};
    applyLocks = 0;
    pl.acquireApplyLock = async () => { applyLocks++; };
  });

  after(() => {
    pl.getPluginInstance = origGetPluginInstance;
    pl.scheduleReapply = origScheduleReapply;
    pl.publishChangeApplied = origPublishChangeApplied;
    pl.acquireApplyLock = origAcquireApplyLock;
    pl.isApplyInProgress = origIsApplyInProgress;
  });

  describe('golden command sequences', function() {
    it('primary_standby with smooth_failover, first apply', async() => {
      const {plugin} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true},
        [{name: 'eth0'}, {name: 'eth1', ready: false, carrier: 0}]);
      await plugin.apply();
      expect(stub.calls).to.deep.equal(GOLDEN.ps_apply);
      expect(plugin._wanStatus.eth0).to.include({seq: 0, ready: true, active: true, inUse: true});
      expect(plugin._wanStatus.eth1).to.include({seq: 1, ready: false, active: false, inUse: false});
    });

    it('primary_standby with smooth_failover, failover to the second WAN', async() => {
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true},
        [{name: 'eth0'}, {name: 'eth1', ready: false, carrier: 0}]);
      await plugin.apply();
      stub.calls.length = 0;
      plugin._wanStatus.eth0.ready = false;
      intfs.eth0.o.carrier = 0;
      plugin._wanStatus.eth1.ready = true;
      intfs.eth1.o.carrier = 1;
      const switched = await plugin._applyActiveGlobalDefaultRouting(true);
      expect(switched).to.be.true;
      expect(stub.calls).to.deep.equal(GOLDEN.ps_failover);
      expect(plugin._wanStatus.eth0).to.include({active: false});
      expect(plugin._wanStatus.eth1).to.include({active: true, inUse: true});
    });

    it('load_balance with one nextHop unready, first apply', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1', ready: false}]);
      await plugin.apply();
      expect(stub.calls).to.deep.equal(GOLDEN.lb_apply);
      expect(plugin._wanStatus.eth0).to.include({seq: 0, ready: true, active: true, inUse: true, weight: 50});
      expect(plugin._wanStatus.eth1).to.include({seq: 1, ready: false, active: false, inUse: false, weight: 50});
    });

    it('load_balance with every nextHop unready marks the first WAN with carrier in use', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0', ready: false, carrier: 0}, {name: 'eth1', ready: false}]);
      await plugin.apply();
      expect(stub.calls).to.deep.equal(GOLDEN.lb_all_down);
      expect(plugin._wanStatus.eth0).to.include({active: false, inUse: false});
      expect(plugin._wanStatus.eth1).to.include({active: false, inUse: true});
    });
  });

  describe('primary_standby inUse', function() {
    it('marks only the active WAN in use when an earlier WAN has no carrier', async() => {
      const {plugin} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true},
        [{name: 'eth0', ready: false, carrier: 0}, {name: 'eth1'}]);
      await plugin.apply();
      expect(plugin._wanStatus.eth1).to.include({active: true, inUse: true});
      expect(plugin._wanStatus.eth0).to.include({active: false, inUse: false});
    });

    it('marks the first WAN in use when no WAN is active and none has carrier', async() => {
      const {plugin} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true},
        [{name: 'eth0', ready: false, carrier: 0}, {name: 'eth1', ready: false, carrier: 0}]);
      await plugin.apply();
      expect(plugin._wanStatus.eth0).to.include({active: false, inUse: true});
      expect(plugin._wanStatus.eth1).to.include({active: false, inUse: false});
    });
  });

  describe('missing WAN interface at apply', function() {
    it('load_balance reports a lost nextHop as switched', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1', present: false}]);
      await plugin.apply();
      await settle();
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth1', false, true]]);
      expect(plugin._wanStatus.eth1).to.include({ready: false, active: false});
    });

    it('primary_standby reports a lost active WAN as switched', async() => {
      const {plugin} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1']},
        [{name: 'eth0', active: true, present: false}, {name: 'eth1'}]);
      await plugin.apply();
      await settle();
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth0', false, true]]);
    });

    it('primary_standby reports a lost standby WAN as not switched', async() => {
      const {plugin} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1']},
        [{name: 'eth0', active: true}, {name: 'eth1', present: false}]);
      await plugin.apply();
      await settle();
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth1', false, false]]);
    });

    it('single reports a lost WAN as not switched', async() => {
      const {plugin} = setup({type: 'single', viaIntf: 'eth0'}, [{name: 'eth0', active: true, present: false}]);
      await plugin.apply();
      await settle();
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth0', false, false]]);
    });
  });

  describe('WAN_CONN_CHECK decisions', function() {
    it('primary_standby schedules an apply when the active WAN goes down', async() => {
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true}, [{name: 'eth0'}, {name: 'eth1'}]);
      await plugin.apply();
      intfs.eth0.o.ready = false;
      connCheck(plugin, 'eth0');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth0', false, true]]);
    });

    it('primary_standby only publishes when a lower ranked WAN comes back', async() => {
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true},
        [{name: 'eth0'}, {name: 'eth1', ready: false}]);
      await plugin.apply();
      intfs.eth1.o.ready = true;
      connCheck(plugin, 'eth1');
      await settle();
      expect(plugin.scheduled).to.be.empty;
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth1', true, false]]);
    });

    it('primary_standby fails back when a higher ranked WAN comes back', async() => {
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true},
        [{name: 'eth0', ready: false}, {name: 'eth1'}]);
      await plugin.apply();
      intfs.eth0.o.ready = true;
      connCheck(plugin, 'eth0');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth0', true, true]]);
    });

    it('primary_standby without failback only publishes when a higher ranked WAN comes back', async() => {
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: false},
        [{name: 'eth0', ready: false}, {name: 'eth1'}]);
      await plugin.apply();
      intfs.eth0.o.ready = true;
      connCheck(plugin, 'eth0');
      await settle();
      expect(plugin.scheduled).to.be.empty;
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth0', true, false]]);
    });

    it('load_balance schedules an apply when a nextHop comes back', async() => {
      const {plugin, intfs} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1', ready: false}]);
      await plugin.apply();
      intfs.eth1.o.ready = true;
      connCheck(plugin, 'eth1');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth1', true, true]]);
    });

    it('load_balance schedules an apply when an active nextHop goes down', async() => {
      const {plugin, intfs} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1'}]);
      await plugin.apply();
      intfs.eth1.o.ready = false;
      connCheck(plugin, 'eth1');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth1', false, true]]);
    });
  });

  describe('new WAN announcement', function() {
    const PS = {type: 'primary_standby', viaIntfs: ['eth0', 'wlan0'], failback: true};
    const summary = (plugin) => plugin.published.map(d => [d.intf, d.ready, d.wanSwitched, d.noNotify === true, Object.keys(d.currentStatus)]);

    // wlan0 is what the app just added: the last apply has no status of it
    async function addWlan(wans) {
      const ctx = setup(PS, wans);
      ctx.plugin._knownWans = wans.map(w => w.name).filter(name => name !== 'wlan0');
      delete ctx.plugin._wanStatus.wlan0;
      await ctx.plugin.apply();
      return ctx;
    }

    it('publishes once when a new WAN passes its first check without changing ready', async() => {
      const {plugin} = await addWlan([{name: 'eth0', ready: false, carrier: 0}, {name: 'wlan0'}]);
      expect(plugin._wanStatus.wlan0.unannounced).to.be.true;
      expect(plugin._wanStatus.eth0.unannounced).to.be.undefined;
      await settle();
      // its ready is still the default until its first check
      expect(plugin.published).to.be.empty;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(summary(plugin)).to.deep.equal([['wlan0', true, false, true, ['eth0', 'wlan0']]]);
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.published).to.have.lengthOf(1);
    });

    it('waits until every WAN has finished its first check', async() => {
      const {plugin, intfs} = await addWlan([{name: 'eth0', pendingTest: true}, {name: 'wlan0'}]);
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.published).to.be.empty;
      intfs.eth0.o.pendingTest = false;
      connCheck(plugin, 'eth0');
      await settle();
      expect(summary(plugin)).to.deep.equal([['wlan0', true, false, true, ['eth0', 'wlan0']]]);
      expect(plugin.published[0].failures).to.deep.equal([]);
    });

    it('queues behind a pending switch so it carries the status after it', async() => {
      const {plugin} = await addWlan([{name: 'eth0'}, {name: 'wlan0'}]);
      const pending = {intf: 'eth0', ready: true, wanSwitched: true, failures: []};
      plugin._pendingChangeDescs = [pending];
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.published).to.be.empty;
      expect(plugin._pendingChangeDescs.map(d => [d.intf, d.noNotify === true])).to.deep.equal([['eth0', false], ['wlan0', true]]);
    });

    it('does not announce again when the first check changes ready', async() => {
      const {plugin, intfs} = await addWlan([{name: 'eth0'}, {name: 'wlan0'}]);
      intfs.wlan0.o.ready = false;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(summary(plugin)).to.deep.equal([['wlan0', false, false, false, ['eth0', 'wlan0']]]);
      expect(plugin._wanStatus.wlan0.unannounced).to.be.undefined;
      // a WAN that never connects is never announced as ready
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.published).to.have.lengthOf(1);
    });

    it('carries every WAN of the first apply of the process, none of them is new to firewalla', async() => {
      // a restarted firerouter has no status of its own yet, every WAN looks new to the plugin
      const {plugin, intfs} = setup(PS, [{name: 'eth0', pendingTest: true}, {name: 'wlan0', pendingTest: true}]);
      plugin._wanStatus = {};
      await plugin.apply();
      expect(plugin._wanStatus.eth0.untested).to.be.undefined;
      expect(plugin._wanStatus.wlan0.untested).to.be.undefined;
      intfs.wlan0.o.pendingTest = false;
      intfs.wlan0.o.ready = false;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.published).to.have.lengthOf(1);
      expect(Object.keys(plugin.published[0].currentStatus)).to.deep.equal(['eth0', 'wlan0']);
    });

    it('still holds back a WAN the config adds on the first apply of the process, and announces it', async() => {
      // firerouter's own start applies nothing, so the config that adds a WAN can be the first apply of the process
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1', 'wlan0'], failback: true},
        [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0', pendingTest: true}]);
      plugin._wanStatus = {};
      plugin._knownWans = ['eth0', 'eth1'];
      await plugin.apply();
      expect(plugin._wanStatus.wlan0.untested).to.be.true;
      expect(plugin._wanStatus.wlan0.unannounced).to.be.true;
      expect(plugin._wanStatus.eth0.untested).to.be.undefined;
      expect(plugin._wanStatus.eth1.unannounced).to.be.undefined;
      // a WAN that is not new fails its first check while the added one is still in its own
      intfs.eth1.o.ready = false;
      connCheck(plugin, 'eth1');
      await settle();
      expect(summary(plugin)).to.deep.equal([['eth1', false, false, false, ['eth0', 'eth1']]]);
      intfs.wlan0.o.pendingTest = false;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(summary(plugin)[1]).to.deep.equal(['wlan0', true, false, true, ['eth0', 'eth1', 'wlan0']]);
    });

    it('keeps the announcement across an apply before the first check', async() => {
      const {plugin} = await addWlan([{name: 'eth0'}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan0.unannounced).to.be.true;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(summary(plugin)).to.deep.equal([['wlan0', true, false, true, ['eth0', 'wlan0']]]);
    });

    it('leaves a new WAN on its first check out of another WAN\'s publish', async() => {
      const {plugin, intfs} = setup({type: 'primary_standby', viaIntfs: ['eth0', 'eth1', 'wlan0'], failback: true},
        [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0', pendingTest: true}]);
      plugin._knownWans = ['eth0', 'eth1'];
      delete plugin._wanStatus.wlan0;
      await plugin.apply();
      intfs.eth1.o.ready = false;
      connCheck(plugin, 'eth1');
      await settle();
      expect(summary(plugin)).to.deep.equal([['eth1', false, false, false, ['eth0', 'eth1']]]);
      intfs.wlan0.o.pendingTest = false;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(summary(plugin)[1]).to.deep.equal(['wlan0', true, false, true, ['eth0', 'eth1', 'wlan0']]);
    });

    it('publishes once without the WAN the config removed', async() => {
      const {plugin} = setup(PS, [{name: 'eth0'}, {name: 'wlan0'}]);
      await plugin.apply();
      plugin.networkConfig = {default: {type: 'primary_standby', viaIntfs: ['eth0'], failback: true}};
      await plugin.apply();
      await settle();
      expect(summary(plugin)).to.deep.equal([['eth0', true, false, true, ['eth0']]]);
      connCheck(plugin, 'eth0');
      await settle();
      expect(plugin.published).to.have.lengthOf(1);
    });

    it('publishes a removal after the reapply it is part of', async() => {
      const {plugin} = setup(PS, [{name: 'eth0'}, {name: 'wlan0'}]);
      await plugin.apply();
      pl.isApplyInProgress = () => true;
      plugin.networkConfig = {default: {type: 'primary_standby', viaIntfs: ['eth0'], failback: true}};
      await plugin.apply();
      await settle();
      expect(plugin.published).to.be.empty;
      pl.isApplyInProgress = origIsApplyInProgress;
      connCheck(plugin, 'eth0');
      await settle();
      expect(summary(plugin)).to.deep.equal([['eth0', true, false, true, ['eth0']]]);
    });

    it('publishes a removal once the remaining WANs have finished their first check', async() => {
      const {plugin, intfs} = setup(PS, [{name: 'eth0'}, {name: 'wlan0'}]);
      await plugin.apply();
      intfs.eth0.o.pendingTest = true;
      plugin.networkConfig = {default: {type: 'primary_standby', viaIntfs: ['eth0'], failback: true}};
      await plugin.apply();
      await settle();
      expect(plugin.published).to.be.empty;
      intfs.eth0.o.pendingTest = false;
      connCheck(plugin, 'eth0');
      await settle();
      expect(summary(plugin)).to.deep.equal([['eth0', true, false, true, ['eth0']]]);
    });

    it('does not announce a WAN the last apply already had', async() => {
      const {plugin} = setup(PS, [{name: 'eth0'}, {name: 'wlan0'}]);
      await plugin.apply();
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.published).to.be.empty;
    });
  });

  describe('load_balance backup WANs', function() {
    it('registers backups after the nextHops, skipping duplicates and a non-array value', async() => {
      const {plugin} = setup(Object.assign({}, LB_BACKUP, {backup: {viaIntfs: ['wlan0', 'eth1', 'wlan0']}}),
        [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(Object.keys(plugin._wanStatus)).to.deep.equal(['eth0', 'eth1', 'wlan0']);
      expect(plugin._wanStatus.wlan0).to.include({seq: 2, backup: true});
      expect(plugin._wanStatus.wlan0.weight).to.be.undefined;
      expect(plugin._wanStatus.eth1.backup).to.be.undefined;

      for (const backup of [{viaIntfs: 'wlan0'}, 'wlan0']) {
        const other = setup(Object.assign({}, LB_BACKUP, {backup}), [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
        await other.plugin.apply();
        expect(Object.keys(other.plugin._wanStatus)).to.deep.equal(['eth0', 'eth1']);
      }

      // the replaced key is no longer read
      const old = setup({type: 'load_balance', nextHops: LB_BACKUP.nextHops, bakIntfs: ['wlan0']}, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await old.plugin.apply();
      expect(Object.keys(old.plugin._wanStatus)).to.deep.equal(['eth0', 'eth1']);
    });

    it('fails the apply when a backup has no interface plugin', async() => {
      const {plugin} = setup(Object.assign({}, LB_BACKUP, {backup: {viaIntfs: ['wlan9']}}), [{name: 'eth0'}, {name: 'eth1'}]);
      let error = null;
      await plugin.apply().catch((err) => { error = err; });
      expect(error).to.contain('wlan9');
    });

    it('reports a lost backup as switched only if it was active', async() => {
      const standby = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0', present: false}]);
      await standby.plugin.apply();
      const active = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0', active: true, present: false}]);
      await active.plugin.apply();
      await settle();
      expect(standby.plugin.published.map(d => [d.intf, d.wanSwitched])).to.deep.equal([['wlan0', false]]);
      expect(active.plugin.published.map(d => [d.intf, d.wanSwitched])).to.deep.equal([['wlan0', true]]);
    });

    it('keeps a ready backup on standby behind the multipath route, without IPv6 or DNS routes', async() => {
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan0).to.include({active: false, inUse: false});
      expect(plugin._wanStatus.eth0).to.include({active: true, inUse: true});
      expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table global_default preference 3');
      expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table main preference 3');
      expect(stub.calls).to.include('sudo ip -4 route add unicast 10.0.3.0/24 dev wlan0 table global_local preference 3');
      // no DNS host route and nothing IPv6 through the standby backup
      expect(stub.matching('add unicast 10.0.3.53')).to.be.empty;
      expect(stub.calls.filter(c => c.includes(' add ') && c.includes('2001:db8:3:'))).to.be.empty;
      // the backup is installed only once the multipath route is in place
      const multipath = at('route add default table main metric 1 nexthop');
      expect(multipath).to.be.above(-1);
      expect(at('dev wlan0')).to.be.above(multipath);
    });

    it('removes DNS routes a standby backup kept in main across a restart, with nothing cached', async() => {
      // a fresh plugin has an empty cache, the routes of the backup that was active before the restart are only in the kernel
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan0).to.include({active: false});
      // only the backup's own DNS routes are removed through it
      expect(stub.calls.filter(c => c.includes(' del ') && c.includes('dev wlan0'))).to.have.members([
        'sudo ip -4 route del unicast 10.0.3.53 via 10.0.3.1 dev wlan0 table main',
        'sudo ip -6 route del unicast 2001:db8:3::53 via 2001:db8:3::1 dev wlan0 table main'
      ]);
      expect(stub.matching('add unicast 10.0.3.53')).to.be.empty;
    });

    it('lets the first ready backup take over when every nextHop is down', async() => {
      const {plugin} = setup(LB_TWO_BACKUPS, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false, carrier: 0},
        {name: 'wlan0', ready: false}, {name: 'wlan1'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan1).to.include({active: true, inUse: true});
      expect(plugin._wanStatus.wlan0).to.include({active: false, inUse: false});
      expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.4.1 dev wlan1 table main preference 4');
      expect(stub.calls).to.include('sudo ip -6 route add unicast default via 2001:db8:4::1 dev wlan1 table main preference 4');
      expect(stub.calls).to.include('sudo ip -4 route add unicast 10.0.4.53 via 10.0.4.1 dev wlan1 table main preference 4');
      expect(stub.calls).to.include('sudo ip -6 route add unicast 2001:db8:4::53 via 2001:db8:4::1 dev wlan1 table main preference 4');
      expect(stub.matching('add unicast default via 2001:db8:3::1')).to.be.empty;
    });

    it('ranks a ready backup below the multipath route and an unready backup below the unready nextHops', async() => {
      const {plugin} = setup(LB_TWO_BACKUPS, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false},
        {name: 'wlan0'}, {name: 'wlan1', ready: false}]);
      await plugin.apply();
      const metricOf = (dev) => Number(stub.calls.find(c => c.includes(`add unicast default via`) && c.includes(`dev ${dev} table main`)).split('preference ')[1]);
      // multipath (1) < ready backup (seq+1) < unready nextHops (101+seq) < unready backup (101+seq, higher seq)
      expect(metricOf('wlan0')).to.equal(3);
      expect(metricOf('eth0')).to.equal(101);
      expect(metricOf('eth1')).to.equal(102);
      expect(metricOf('wlan1')).to.equal(104);
    });

    it('drops the backup and its DNS and IPv6 routes when a nextHop comes back', async() => {
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan0.active).to.be.true;
      stub.calls.length = 0;
      plugin._wanStatus.eth0.ready = true;
      const switched = await plugin._applyActiveGlobalDefaultRouting(true);
      expect(switched).to.be.true;
      expect(plugin._wanStatus.wlan0).to.include({active: false, inUse: false});
      expect(stub.calls).to.include('sudo ip -4 route del unicast 10.0.3.53 via 10.0.3.1 dev wlan0 table main');
      expect(stub.calls).to.include('sudo ip -6 route del unicast 2001:db8:3::53 via 2001:db8:3::1 dev wlan0 table main');
      expect(stub.matching('add unicast 10.0.3.53')).to.be.empty;
      expect(stub.matching('add unicast default via 2001:db8:3::1')).to.be.empty;
      expect(plugin._dnsRoutes.wlan0).to.be.empty;
    });

    it('reports the takeover by a backup as a WAN switch', async() => {
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan0.active).to.be.false;
      plugin._wanStatus.eth0.ready = false;
      plugin._wanStatus.eth1.ready = false;
      const switched = await plugin._applyActiveGlobalDefaultRouting(true);
      expect(switched).to.be.true;
      expect(plugin._wanStatus.wlan0).to.include({active: true, inUse: true});
      expect(plugin._getActiveWANNames()).to.deep.equal(['wlan0']);
    });

    it('removes the DNS routes a former nextHop left in main when it becomes a backup', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}, {viaIntf: 'wlan0', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      const dnsRouteAdds = () => stub.calls.filter(c => /(add|replace) unicast (10\.0\.3\.53|2001:db8:3::53) /.test(c));
      expect(dnsRouteAdds()).to.not.be.empty;
      stub.calls.length = 0;
      plugin.networkConfig = {default: LB_BACKUP};
      await plugin.apply();
      expect(plugin._wanStatus.wlan0).to.include({backup: true, active: false});
      expect(stub.calls).to.include('sudo ip -4 route del unicast 10.0.3.53 via 10.0.3.1 dev wlan0 table main');
      expect(stub.calls).to.include('sudo ip -6 route del unicast 2001:db8:3::53 via 2001:db8:3::1 dev wlan0 table main');
      expect(dnsRouteAdds()).to.be.empty;
      expect(plugin._dnsRoutes.wlan0 || []).to.be.empty;
    });

    it('keeps the backup selection on an apply for one address family', async() => {
      const {plugin} = setup(LB_TWO_BACKUPS, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false},
        {name: 'wlan0', ready: false}, {name: 'wlan1'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan1.active).to.be.true;
      plugin._wanStatus.wlan0.ready = true;
      await plugin._applyActiveGlobalDefaultRouting(true, 6);
      expect(plugin._wanStatus.wlan1.active).to.be.true;
      expect(plugin._wanStatus.wlan0.active).to.be.false;
      await plugin._applyActiveGlobalDefaultRouting(true, 4);
      expect(plugin._wanStatus.wlan1.active).to.be.true;
      await plugin._applyActiveGlobalDefaultRouting(true);
      expect(plugin._wanStatus.wlan0.active).to.be.true;
      expect(plugin._wanStatus.wlan1.active).to.be.false;
    });

    it('repeats a load_balance apply without backups with the same commands', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1', ready: false}]);
      await plugin.apply();
      await plugin.apply();
      await plugin.apply();
      // a repeated apply first removes the DNS routes the last one cached in main, by address family
      const mainDefaultDel = GOLDEN.lb_apply.indexOf('sudo ip -6 route del unicast default table main') + 1;
      const repeat = [].concat(GOLDEN.lb_apply.slice(0, mainDefaultDel), [
        'sudo ip -4 route del unicast 10.0.1.53 via 10.0.1.1 dev eth0 table main',
        'sudo ip -4 route del unicast 10.0.2.53 via 10.0.2.1 dev eth1 table main',
        'sudo ip -6 route del unicast 2001:db8:1::53 via 2001:db8:1::1 dev eth0 table main',
        'sudo ip -6 route del unicast 2001:db8:2::53 via 2001:db8:2::1 dev eth1 table main'
      ], GOLDEN.lb_apply.slice(mainDefaultDel));
      expect(stub.calls).to.deep.equal([].concat(GOLDEN.lb_apply, repeat, repeat));
      expect(plugin._dnsRoutes.eth0.length).to.be.equal(2);
    });

    it('records the address family of every load_balance nextHop DNS route', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1', ready: false}]);
      await plugin.apply();
      const afs = Object.values(plugin._dnsRoutes).flat().map(r => [r.dest, r.af]);
      expect(afs).to.have.deep.members([['10.0.1.53', 4], ['2001:db8:1::53', 6], ['10.0.2.53', 4], ['2001:db8:2::53', 6]]);
    });

    it('removes a nextHop IPv6 DNS route in main on a flush after an IPv6 only apply', async() => {
      const {plugin} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1'}]);
      await plugin.apply();
      // the EVENT_IP6_CHANGE path
      await plugin.flush(6);
      await plugin._applyActiveGlobalDefaultRouting(true, 6);
      stub.calls.length = 0;
      await plugin.flush(6);
      expect(stub.calls).to.include('sudo ip -6 route del unicast 2001:db8:1::53 via 2001:db8:1::1 dev eth0 table main');
      expect(stub.calls).to.include('sudo ip -6 route del unicast 2001:db8:2::53 via 2001:db8:2::1 dev eth1 table main');
      expect(stub.matching('route del unicast 10.0.')).to.be.empty;
    });

    it('removes the route to a nextHop DNS server that is gone at the next apply', async() => {
      const {plugin, intfs} = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}, {viaIntf: 'eth1', weight: 50}]},
        [{name: 'eth0'}, {name: 'eth1'}]);
      await plugin.apply();
      intfs.eth0.getDns4Nameservers = async () => ['10.0.1.54'];
      stub.calls.length = 0;
      await plugin.apply();
      expect(stub.calls).to.include('sudo ip -4 route del unicast 10.0.1.53 via 10.0.1.1 dev eth0 table main');
      expect(stub.matching('add unicast 10.0.1.53')).to.be.empty;
      expect(plugin._dnsRoutes.eth0.map(r => r.dest)).to.not.include('10.0.1.53');
    });

    it('removes the cached DNS routes in main before a repeated single WAN apply re-adds them', async() => {
      const {plugin} = setup({type: 'single', viaIntf: 'eth0'}, [{name: 'eth0'}]);
      await plugin.apply();
      stub.calls.length = 0;
      await plugin.apply();
      const del = at('sudo ip -4 route del unicast 10.0.1.53 via 10.0.1.1 dev eth0 table main');
      expect(del).to.be.above(-1);
      expect(at('sudo ip -4 route add unicast 10.0.1.53 via 10.0.1.1 dev eth0 table main')).to.be.above(del);
      expect(plugin._dnsRoutes.eth0.length).to.be.equal(2);
    });
  });

  describe('load_balance backup WAN_CONN_CHECK', function() {
    it('only publishes when a standby backup goes down or comes back', async() => {
      const {plugin, intfs} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      intfs.wlan0.o.ready = false;
      connCheck(plugin, 'wlan0');
      intfs.wlan0.o.ready = true;
      connCheck(plugin, 'wlan0');
      await settle();
      expect(plugin.scheduled).to.be.empty;
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['wlan0', false, false], ['wlan0', true, false]]);
      expect(plugin.published[0].currentStatus.wlan0.backup).to.be.true;
      expect(plugin.published[0].currentStatus.eth0.backup).to.be.undefined;
    });

    it('moves only the standby backup default route to its new metric when its ready state changes', async() => {
      const {plugin, intfs} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      const ownRoutesOnly = () => {
        expect(stub.calls.filter(c => /route flush table \S+$/.test(c))).to.be.empty;
        expect(stub.calls.filter(c => (c.includes(' route ') || c.includes(' r show ')) && !c.includes('wlan0'))).to.be.empty;
        expect(stub.matching('10.0.3.53')).to.be.empty;
        expect(stub.matching('2001:db8:3:')).to.be.empty;
      };
      for (const [ready, metric] of [[false, 103], [true, 3]]) {
        stub.calls.length = 0;
        intfs.wlan0.o.ready = ready;
        connCheck(plugin, 'wlan0');
        await settle();
        ownRoutesOnly();
        expect(stub.calls).to.include(`sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table main preference ${metric}`);
        expect(stub.calls).to.include(`sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table global_default preference ${metric}`);
        // a ready flip leaves the output SNAT rules alone, as on master
        expect(stub.matching('FR_OUTPUT_SNAT')).to.be.empty;
      }
      expect(plugin.scheduled).to.be.empty;
      expect(reapplies).to.be.equal(0);
      expect(plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['wlan0', false, false], ['wlan0', true, false]]);
    });

    it('schedules an apply when a backup comes back and nothing is active', async() => {
      const {plugin, intfs} = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0', ready: false}]);
      await plugin.apply();
      intfs.wlan0.o.ready = true;
      connCheck(plugin, 'wlan0');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['wlan0', true, true]]);
    });

    it('schedules an apply when the active backup goes down', async() => {
      const {plugin, intfs} = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await plugin.apply();
      intfs.wlan0.o.ready = false;
      connCheck(plugin, 'wlan0');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['wlan0', false, true]]);
    });

    it('schedules an apply when a nextHop comes back while a backup is active', async() => {
      const {plugin, intfs} = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await plugin.apply();
      intfs.eth1.o.ready = true;
      connCheck(plugin, 'eth1');
      expect(plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth1', true, true]]);
    });

    it('fails back to a higher ranked backup only with backup failback, which defaults to on', async() => {
      for (const [failback, scheduled] of [[true, 1], [false, 0], [undefined, 1]]) {
        const {plugin, intfs} = setup(Object.assign({}, LB_TWO_BACKUPS, {backup: {viaIntfs: ['wlan0', 'wlan1'], failback}}), [{name: 'eth0', ready: false}, {name: 'eth1', ready: false},
          {name: 'wlan0', ready: false}, {name: 'wlan1'}]);
        await plugin.apply();
        intfs.wlan0.o.ready = true;
        connCheck(plugin, 'wlan0');
        expect(plugin.scheduled.length).to.be.equal(scheduled);
      }
    });
  });

  describe('load_balance backup address changes', function() {
    async function standby() {
      const ctx = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await ctx.plugin.apply();
      stub.calls.length = 0;
      return ctx;
    }

    it('updates only the standby backup routes on an IPv4 change', async() => {
      const {plugin} = await standby();
      plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: 'wlan0'}));
      await settle();
      expect(reapplies).to.be.equal(0);
      expect(stub.calls.filter(c => /route flush table \S+$/.test(c))).to.be.empty;
      const routeCmds = stub.calls.filter(c => c.includes(' route ') || c.includes(' r show '));
      expect(routeCmds.filter(c => !c.includes('wlan0'))).to.be.empty;
      expect(stub.calls).to.include('sudo ip -4 route flush table global_default dev wlan0');
      expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table main preference 3');
      expect(stub.matching('10.0.3.53')).to.be.empty;
      expect(stub.calls).to.include('sudo iptables -w -t nat -F FR_OUTPUT_SNAT');
    });

    it('keeps a ready standby backup below the active lower ranked backup on an IPv4 change', async() => {
      const {plugin, intfs} = setup(Object.assign({}, LB_TWO_BACKUPS, {backup: {viaIntfs: ['wlan0', 'wlan1'], failback: false}}), [{name: 'eth0', ready: false}, {name: 'eth1', ready: false},
        {name: 'wlan0', ready: false}, {name: 'wlan1'}]);
      await plugin.apply();
      expect(plugin._wanStatus.wlan1.active).to.be.true;
      intfs.wlan0.o.ready = true;
      plugin._wanStatus.wlan0.ready = true;
      stub.calls.length = 0;
      plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: 'wlan0'}));
      await settle();
      expect(reapplies).to.be.equal(0);
      // wlan1 is active at metric 4, wlan0 stays at its unready metric behind it
      expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table main preference 103');
      expect(stub.matching('dev wlan0 table main preference 3')).to.be.empty;
      expect(stub.calls.filter(c => (c.includes(' route ') || c.includes(' r show ')) && !c.includes('wlan0'))).to.be.empty;
    });

    it('adds no IPv6 route for the standby backup on an IPv6 change', async() => {
      const {plugin} = await standby();
      plugin.onEvent(event.buildEvent(event.EVENT_IP6_CHANGE, {intf: 'wlan0'}));
      await settle();
      expect(stub.calls.filter(c => /route flush table \S+$/.test(c))).to.be.empty;
      expect(stub.calls.filter(c => (c.includes(' route ') || c.includes(' r show ')) && !c.includes('wlan0'))).to.be.empty;
      expect(stub.matching('route add')).to.be.empty;
      expect(stub.matching('route replace')).to.be.empty;
    });

    it('re-applies as before on an address change of the active backup or a nextHop', async() => {
      const {plugin} = await standby();
      plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: 'eth0'}));
      expect(reapplies).to.be.equal(1);
      plugin._wanStatus.wlan0.active = true;
      plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: 'wlan0'}));
      expect(reapplies).to.be.equal(2);
      plugin.onEvent(event.buildEvent(event.EVENT_IP6_CHANGE, {intf: 'wlan0'}));
      await settle();
      expect(stub.calls).to.include('sudo ip -6 route flush table global_default');
    });
  });

  describe('backup object takeover and hold', function() {
    const defaultVia = (dev, table = 'main', af = 4) => stub.calls.filter(c => c.includes(`-${af} route add unicast default via`) && c.includes(`dev ${dev} table ${table} `));
    const multipath = (af = 4) => stub.calls.filter(c => c.startsWith(`sudo ip -${af} route add default table main metric 1`));

    // the WAN_CONN_CHECK path: the interface turns (un)ready, then the scheduled apply runs
    async function turn(ctx, intf, ready) {
      ctx.intfs[intf].o.ready = ready;
      ctx.plugin.scheduled = [];
      connCheck(ctx.plugin, intf);
      const scheduled = ctx.plugin.scheduled.map(d => [d.intf, d.ready, d.wanSwitched]);
      stub.calls.length = 0;
      if (scheduled.length > 0)
        await ctx.plugin._applyActiveGlobalDefaultRouting(true);
      return scheduled;
    }
    const activeNames = (plugin) => plugin._getActiveWANNames();

    it('registers primary_standby backups after the viaIntfs and ignores them under single', async() => {
      const {plugin} = setup(Object.assign({}, PS_BACKUP, {backup: {viaIntfs: ['wlan0', 'eth1']}}), [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      expect(Object.keys(plugin._wanStatus)).to.deep.equal(['eth0', 'eth1', 'wlan0']);
      expect(plugin._wanStatus.wlan0).to.include({seq: 2, backup: true, active: false});
      expect(plugin.getWANConnStates().wlan0.backup).to.be.true;

      const single = setup({type: 'single', viaIntf: 'eth0', backup: {viaIntfs: ['wlan0']}}, [{name: 'eth0'}, {name: 'wlan0'}]);
      await single.plugin.apply();
      expect(Object.keys(single.plugin._wanStatus)).to.deep.equal(['eth0']);
    });

    it('counts backups when a lost primary_standby WAN reports a switch', async() => {
      const withBackup = setup({type: 'primary_standby', viaIntfs: ['eth0'], backup: {viaIntfs: ['wlan0']}},
        [{name: 'eth0', active: true, present: false}, {name: 'wlan0'}]);
      await withBackup.plugin.apply();
      const without = setup({type: 'primary_standby', viaIntfs: ['eth0']}, [{name: 'eth0', active: true, present: false}]);
      await without.plugin.apply();
      await settle();
      expect(withBackup.plugin.published.map(d => [d.intf, d.wanSwitched])).to.deep.equal([['eth0', true]]);
      expect(without.plugin.published.map(d => [d.intf, d.wanSwitched])).to.deep.equal([['eth0', false]]);
    });

    it('primary_standby moves from the active backup to any viaIntf that turns ready, not only the first', async() => {
      const ctx = setup(PS_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(await turn(ctx, 'eth1', true)).to.deep.equal([['eth1', true, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth1']);
      expect(defaultVia('eth1').map(c => c.split('preference ')[1])).to.deep.equal(['2']);
      expect(defaultVia('eth1', 'main', 6)).to.not.be.empty;
      expect(defaultVia('wlan0', 'main', 6)).to.be.empty;
      // among viaIntfs the top level failback still decides, off by default
      expect(await turn(ctx, 'eth0', true)).to.deep.equal([]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth1']);
    });

    it('load_balance moves from the active backup to the nextHops that turn ready, one by one', async() => {
      const ctx = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(await turn(ctx, 'eth1', true)).to.deep.equal([['eth1', true, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth1']);
      expect(multipath()).to.deep.equal(['sudo ip -4 route add default table main metric 1 nexthop via 10.0.2.1 dev eth1 weight 50']);
      expect(ctx.plugin._wanStatus.wlan0).to.include({active: false, inUse: false});
      // the unready nextHop stays out of the multipath route
      expect(defaultVia('eth0').map(c => c.split('preference ')[1])).to.deep.equal(['101']);
      expect(await turn(ctx, 'eth0', true)).to.deep.equal([['eth0', true, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth0', 'eth1']);
      expect(multipath()).to.deep.equal(['sudo ip -4 route add default table main metric 1 nexthop via 10.0.1.1 dev eth0 weight 50 nexthop via 10.0.2.1 dev eth1 weight 50']);
      expect(multipath(6)).to.deep.equal(['sudo ip -6 route add default table main metric 1 nexthop via 2001:db8:1::1 dev eth0 weight 50 nexthop via 2001:db8:2::1 dev eth1 weight 50']);
    });

    it('load_balance with backupFailback off keeps traffic on the backup until it fails', async() => {
      const ctx = setup(Object.assign({}, LB_BACKUP, {backupFailback: false}), [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await ctx.plugin.apply();
      expect(await turn(ctx, 'eth0', true)).to.deep.equal([]);
      await settle();
      expect(ctx.plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth0', true, false]]);
      // a full apply, e.g. a config POST, keeps the hold: the ready nextHop sits behind the backup, out of the multipath route
      stub.calls.length = 0;
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(multipath()).to.be.empty;
      expect(defaultVia('eth0').map(c => c.split('preference ')[1])).to.deep.equal(['101']);
      expect(defaultVia('wlan0').map(c => c.split('preference ')[1])).to.deep.equal(['3']);
      // the plain seq order applies once the backup fails
      expect(await turn(ctx, 'wlan0', false)).to.deep.equal([['wlan0', false, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth0']);
    });

    it('load_balance with backup failback off keeps the lower ranked backup', async() => {
      const ctx = setup({type: 'load_balance', nextHops: [{viaIntf: 'eth0', weight: 50}], backup: {viaIntfs: ['eth1', 'wlan0'], failback: false}},
        [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(await turn(ctx, 'eth1', true)).to.deep.equal([]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(await turn(ctx, 'eth0', true)).to.deep.equal([['eth0', true, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth0']);
    });

    it('load_balance with backups keeps the nextHop selection on an apply for one address family', async() => {
      const ctx = setup(LB_BACKUP, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}]);
      await ctx.plugin.apply();
      ctx.plugin._wanStatus.eth0.ready = true;
      for (const af of [6, 4]) {
        await ctx.plugin._applyActiveGlobalDefaultRouting(true, af);
        expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      }
      await ctx.plugin._applyActiveGlobalDefaultRouting(true);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth0']);
    });

    it('primary_standby with backupFailback off holds the viaIntfs through a takeover between backups, an IPv6 apply and config POSTs', async() => {
      const def = Object.assign({}, PS_TWO_BACKUPS, {backupFailback: false});
      const ctx = setup(def, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}, {name: 'wlan1'}]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth0']);
      expect(await turn(ctx, 'eth0', false)).to.deep.equal([['eth0', false, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth1']);
      expect(await turn(ctx, 'eth1', false)).to.deep.equal([['eth1', false, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(await turn(ctx, 'wlan0', false)).to.deep.equal([['wlan0', false, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan1']);
      // eth0 is held
      expect(await turn(ctx, 'eth0', true)).to.deep.equal([]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan1']);
      // wlan0 takes over from wlan1 (backup failback on by default), eth0 stays held behind it
      expect(await turn(ctx, 'wlan0', true)).to.deep.equal([['wlan0', true, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(defaultVia('eth0').map(c => c.split('preference ')[1])).to.deep.equal(['101']);
      expect(defaultVia('wlan0').map(c => c.split('preference ')[1])).to.deep.equal(['3']);
      // the EVENT_IP6_CHANGE path for eth0 keeps IPv6 on the backup
      stub.calls.length = 0;
      await ctx.plugin.flush(6);
      await ctx.plugin._applyActiveGlobalDefaultRouting(true, 6);
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      expect(defaultVia('wlan0', 'main', 6)).to.not.be.empty;
      expect(defaultVia('eth0', 'main', 6)).to.be.empty;
      // an IPv4 change of the held eth0 under smooth_failover keeps it behind the backup
      stub.calls.length = 0;
      ctx.plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: 'eth0'}));
      await settle();
      expect(defaultVia('eth0').map(c => c.split('preference ')[1])).to.deep.equal(['101']);
      // a config POST keeps the hold; one that ranks wlan1 first moves traffic to it, still not to eth0
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      ctx.plugin.networkConfig = {default: Object.assign({}, def, {backup: {viaIntfs: ['wlan1', 'wlan0']}})};
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan1']);
      // once the holder fails, the ready primary wins over the ready backup
      expect(await turn(ctx, 'wlan1', false)).to.deep.equal([['wlan1', false, true]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['eth0']);
    });

    it('a backup inherits only its own state across a config POST', async() => {
      // wlan1 lands on the seq where wlan0 was active, it must not become a second holder
      const def = Object.assign({}, PS_BACKUP, {backup: {viaIntfs: ['wlan0'], failback: false}});
      const ctx = setup(def, [{name: 'eth0', ready: false}, {name: 'eth1', ready: false}, {name: 'wlan0'}, {name: 'wlan1'}]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      ctx.plugin.networkConfig = {default: Object.assign({}, def, {backup: {viaIntfs: ['wlan1', 'wlan0'], failback: false}})};
      await ctx.plugin.apply();
      expect(ctx.plugin._wanStatus.wlan1).to.include({seq: 2, active: false});
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      // a former primary does not hand a backup its state either
      ctx.plugin.networkConfig = {default: {type: 'primary_standby', viaIntfs: ['eth0', 'wlan1'], backup: {viaIntfs: ['eth1']}}};
      ctx.plugin._wanStatus.eth1.active = true;
      ctx.plugin._wanStatus.eth1.ready = true;
      await ctx.plugin.apply();
      expect(ctx.plugin._wanStatus.eth1).to.include({backup: true});
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan1']);
    });

    it('a primary does not inherit the state of a backup on its former seq', async() => {
      // eth2 lands on the seq where the active wlan0 was; a missing eth2 must not report its loss as a switch
      const ctx = setup({type: 'primary_standby', viaIntfs: ['eth0'], backup: {viaIntfs: ['wlan0']}},
        [{name: 'eth0', ready: false}, {name: 'wlan0'}, {name: 'eth2', present: false}]);
      await ctx.plugin.apply();
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
      await settle();
      ctx.plugin.published = [];
      ctx.plugin.networkConfig = {default: {type: 'primary_standby', viaIntfs: ['eth0', 'eth2'], backup: {viaIntfs: ['wlan0']}}};
      await ctx.plugin.apply();
      await settle();
      expect(ctx.plugin._wanStatus.eth2).to.include({seq: 1, active: false, ready: false});
      expect(ctx.plugin.published.map(d => [d.intf, d.ready, d.wanSwitched])).to.deep.equal([['eth2', false, false]]);
      expect(activeNames(ctx.plugin)).to.deep.equal(['wlan0']);
    });

    it('primary_standby refreshes only a standby backup on its address change, with its DNS routes', async() => {
      for (const pluginConfig of [{smooth_failover: true}, {}]) {
        stub.reset();
        stub.failOn(' route del ');
        reapplies = 0;
        const {plugin} = setup(PS_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}], pluginConfig);
        await plugin.apply();
        stub.calls.length = 0;
        plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: 'wlan0'}));
        await settle();
        expect(reapplies).to.be.equal(0);
        expect(stub.calls.filter(c => (c.includes(' route ') || c.includes(' r show ')) && !c.includes('wlan0'))).to.be.empty;
        expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table main preference 3');
        expect(stub.calls).to.include('sudo ip -4 route add unicast 10.0.3.53 via 10.0.3.1 dev wlan0 table main preference 3');
      }
    });

    it('refreshes only a standby backup when its link with a static IP comes up', async() => {
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0', staticIP: true}, {name: 'eth1'}, {name: 'wlan0', staticIP: true}]);
      await plugin.apply();
      stub.calls.length = 0;
      plugin.onEvent(event.buildEvent(event.EVENT_IF_UP, {intf: 'wlan0'}));
      await settle();
      expect(applyLocks).to.be.equal(0);
      expect(stub.calls).to.include('sudo ip -4 route add unicast default via 10.0.3.1 dev wlan0 table main preference 3');
      expect(stub.calls.filter(c => (c.includes(' route ') || c.includes(' r show ')) && !c.includes('wlan0'))).to.be.empty;
      // the output SNAT rules are rebuilt as the full apply did
      expect(stub.calls).to.include('sudo iptables -w -t nat -F FR_OUTPUT_SNAT');
      expect(stub.matching('-A FR_OUTPUT_SNAT -s 10.0.3.2 -o eth0 -j MASQUERADE')).to.not.be.empty;
      plugin.onEvent(event.buildEvent(event.EVENT_IF_UP, {intf: 'eth0'}));
      expect(applyLocks).to.be.equal(1);
    });
  });

  describe('backup flag on the wire', function() {
    it('marks only backups in the conn states', async() => {
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      const states = plugin.getWANConnStates();
      expect(states.wlan0.backup).to.be.true;
      expect(states.eth0).to.not.have.property('backup');
      expect(plugin.getWANConnState('wlan0').backup).to.be.true;
      expect(plugin.getWANConnState('eth0')).to.not.have.property('backup');
      const enriched = await plugin.enrichWanStatus(states);
      expect(enriched.wlan0.backup).to.be.true;
      expect(enriched.eth1).to.not.have.property('backup');
    });

    it('passes the flag to the interface wanConnState', async() => {
      const {plugin} = setup(LB_BACKUP, [{name: 'eth0'}, {name: 'eth1'}, {name: 'wlan0'}]);
      await plugin.apply();
      const InterfaceBasePlugin = stub.load(require.resolve('../../plugins/interface/intf_base_plugin.js'));
      delete require.cache[routingPath];
      pl.getPluginInstance = (category, name) => category === 'routing' && name === 'global' ? plugin : undefined;
      const wlan0 = new InterfaceBasePlugin('wlan0');
      wlan0._wanConnState = {ready: true};
      expect(wlan0.getWANConnState()).to.include({ready: true, active: false, inUse: false, backup: true});
      expect(new InterfaceBasePlugin('eth0').getWANConnState()).to.not.have.property('backup');
    });
  });

  describe('wan_switched across a gap with no active WAN', function() {
    const PS = {type: 'primary_standby', viaIntfs: ['eth0', 'eth1'], failback: true};
    // sets the ready state of each WAN and applies the active WANs as a WAN_CONN_CHECK does
    async function readyAndApply(plugin, intfs, ready) {
      for (const name of Object.keys(ready)) {
        plugin._wanStatus[name].ready = ready[name];
        intfs[name].o.ready = ready[name];
        intfs[name].o.carrier = ready[name] ? 1 : 0;
      }
      await plugin._applyActiveGlobalDefaultRoutingAndNotify(true);
    }
    const origLoader = {isApplyInProgress: pl.isApplyInProgress, getLastAppliedTimestamp: pl.getLastAppliedTimestamp};
    let lastApplied;
    let applying;
    beforeEach(() => {
      lastApplied = null;
      applying = false;
      pl.isApplyInProgress = () => applying;
      pl.getLastAppliedTimestamp = () => lastApplied;
    });
    afterEach(() => {
      Object.assign(pl, origLoader);
    });
    function setupNotified() {
      const {plugin, intfs} = setup(PS, [{name: 'eth0'}, {name: 'eth1', ready: false, carrier: 0}]);
      plugin.notified = [];
      plugin.propagateEvent = (e) => { plugin.notified.push(plugin._getActiveWANNames()); };
      return {plugin, intfs};
    }

    it('notifies the first active WAN', async() => {
      const {plugin} = setupNotified();
      await plugin.apply();
      expect(plugin.notified).to.deep.equal([['eth0']]);
    });
    it('does not notify the gap, nor the same WAN coming back', async() => {
      const {plugin, intfs} = setupNotified();
      await plugin.apply();
      await readyAndApply(plugin, intfs, {eth0: false});
      expect(plugin._getActiveWANNames()).to.deep.equal([]);
      await readyAndApply(plugin, intfs, {eth0: true});
      expect(plugin._getActiveWANNames()).to.deep.equal(['eth0']);
      expect(plugin.notified).to.deep.equal([['eth0']]);
    });
    it('notifies the same WAN coming back when a reapply ran or runs during the gap', async() => {
      // the reapply on the DHCP lease's ipchange set up dns and upnp with no active WAN
      const {plugin, intfs} = setupNotified();
      await plugin.apply();
      await readyAndApply(plugin, intfs, {eth0: false});
      lastApplied = Date.now() / 1000;
      await readyAndApply(plugin, intfs, {eth0: true});
      expect(plugin.notified).to.deep.equal([['eth0'], ['eth0']]);
      await readyAndApply(plugin, intfs, {eth0: false});
      applying = true;
      await readyAndApply(plugin, intfs, {eth0: true});
      expect(plugin.notified).to.deep.equal([['eth0'], ['eth0'], ['eth0']]);
    });
    it('notifies the same WAN coming back after a full apply that found no active WAN', async() => {
      // the secondary WAN is active, then a hotplug or config reapply runs while it is absent: the new status has no active
      // WAN before and after, and the subscribers it applies are set up with no active WAN
      const {plugin, intfs} = setup(PS, [{name: 'eth0', ready: false, carrier: 0}, {name: 'eth1'}]);
      plugin.notified = [];
      plugin.propagateEvent = (e) => { plugin.notified.push(plugin._getActiveWANNames()); };
      await plugin.apply();
      expect(plugin.notified).to.deep.equal([['eth1']]);
      Object.assign(intfs.eth1.o, {present: false, ready: false, carrier: 0});
      applying = true;
      await plugin.apply();
      applying = false;
      lastApplied = Date.now() / 1000;
      expect(plugin._getActiveWANNames()).to.deep.equal([]);
      Object.assign(intfs.eth1.o, {present: true});
      await readyAndApply(plugin, intfs, {eth1: true});
      expect(plugin._getActiveWANNames()).to.deep.equal(['eth1']);
      expect(plugin.notified).to.deep.equal([['eth1'], ['eth1']]);
    });
    it('takes the WANs of a full apply that is no switch as what the subscribers are set up for', async() => {
      const {plugin, intfs} = setupNotified();
      Object.assign(intfs.eth1.o, {ready: true, carrier: 1});
      plugin._wanStatus.eth1.ready = true;
      await plugin.apply();
      expect(plugin.notified).to.deep.equal([['eth0']]);
      // a config reorders the WANs, the status is kept by seq, so the active WAN is eth1 before and after
      Object.assign(plugin._wanStatus.eth0, {seq: 1, active: false});
      Object.assign(plugin._wanStatus.eth1, {seq: 0, active: true});
      await plugin._applyActiveGlobalDefaultRoutingAndNotify(false);
      expect(plugin._getActiveWANNames()).to.deep.equal(['eth1']);
      await readyAndApply(plugin, intfs, {eth0: false, eth1: false});
      await readyAndApply(plugin, intfs, {eth1: true});
      expect(plugin._getActiveWANNames()).to.deep.equal(['eth1']);
      expect(plugin.notified).to.deep.equal([['eth0']]);
    });
    it('notifies another WAN coming back after the gap', async() => {
      const {plugin, intfs} = setupNotified();
      await plugin.apply();
      await readyAndApply(plugin, intfs, {eth0: false});
      await readyAndApply(plugin, intfs, {eth1: true});
      await readyAndApply(plugin, intfs, {eth1: false});
      await readyAndApply(plugin, intfs, {eth0: true});
      expect(plugin.notified).to.deep.equal([['eth0'], ['eth1'], ['eth0']]);
    });
    it('still notifies a failover without a gap', async() => {
      const {plugin, intfs} = setupNotified();
      await plugin.apply();
      await readyAndApply(plugin, intfs, {eth0: false, eth1: true});
      expect(plugin.notified).to.deep.equal([['eth0'], ['eth1']]);
    });
    it('applies a WAN that turns ready right away when no WAN is active', async() => {
      const {plugin, intfs} = setupNotified();
      await plugin.apply();
      plugin.lastApplyTimestamp = Date.now();
      expect(plugin.getApplyTimeoutInterval({ready: true, failures: []})).to.equal(10);
      await readyAndApply(plugin, intfs, {eth0: false});
      expect(plugin.getApplyTimeoutInterval({ready: true, failures: []})).to.equal(0.5);
      expect(plugin.getApplyTimeoutInterval({ready: false, failures: [{type: 'carrier'}]})).to.equal(3);
    });
  });
});
