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

// Off-box suite for the DHCP client restart that failed WAN connectivity checks trigger: the backoff, the rule of the base class
// and the ping signal the check hands to the rule. The commands are recorded, not run.

const chai = require('chai');
const expect = chai.expect;

const stub = require('./stub_exec.js');
const InterfaceBasePlugin = stub.load(require.resolve('../../plugins/interface/intf_base_plugin.js'));
const PhyInterfacePlugin = stub.load(require.resolve('../../plugins/interface/phy_intf_plugin.js'));
const PPPoEInterfacePlugin = stub.load(require.resolve('../../plugins/interface/pppoe_intf_plugin.js'));
const pl = require('../../plugins/plugin_loader.js');
const event = require('../../core/event.js');

const origGetPluginInstance = pl.getPluginInstance;
const origAcquireApplyLock = pl.acquireApplyLock;

const flush = () => new Promise(resolve => setTimeout(resolve, 2));

// the global routing plugin as the restart rule sees it, with the plugins on its active list
function installRouting(activeWans) {
  pl.getPluginInstance = (category, name) => {
    if (category === 'routing' && name === 'global')
      return {getActiveWANPlugins: () => activeWans, getWANConnState: () => null};
  };
}

// a DHCP WAN that is ready, with its probes stubbed
function wan(Klass, {dhcp = true, carrier = '1', reachable = false} = {}) {
  const plugin = stub.build(Klass, 'wan0', {meta: {type: 'wan'}, enabled: true, dhcp});
  plugin._wanConnState = {ready: true, successCount: 4, failureCount: 0};
  plugin.publishWANStateChange = async () => {};
  plugin.isEthernetBasedInterface = () => false;
  plugin.carrierState = async () => carrier;
  plugin.gatewayReachable = async () => reachable;
  plugin.restarts = [];
  plugin.renewDHCPLease = async () => {
    plugin.restarts.push(plugin._wanConnState.failureCount);
    return {};
  };
  return plugin;
}

// n failed checks, one after the other; returns the number of each check that restarted the client
async function failChecks(plugin, n, payload = {}) {
  const restartedAt = [];
  for (let i = 1; i <= n; i++) {
    const before = plugin.restarts.length;
    plugin.onEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, Object.assign({intf: plugin.name, active: false, failures: [], carrier: true}, payload)));
    await flush();
    if (plugin.restarts.length > before)
      restartedAt.push(i);
  }
  return restartedAt;
}

describe('Test DHCP client restart on failed wan checks', function() {
  this.timeout(30000);

  beforeEach(() => {
    stub.reset();
    installRouting([{}]);
    pl.acquireApplyLock = async () => {};
  });

  after(() => {
    pl.getPluginInstance = origGetPluginInstance;
    pl.acquireApplyLock = origAcquireApplyLock;
  });

  describe('backoff', () => {
    it('should restart at failure counts 4, 8, 16, 32, 64 and 128, not in between', async() => {
      const plugin = wan(InterfaceBasePlugin);
      const restartedAt = await failChecks(plugin, 130);
      expect(restartedAt).to.deep.equal([4, 8, 16, 32, 64, 128]);
      expect(plugin.restarts).to.deep.equal([4, 8, 16, 32, 64, 128]);
    });

  });

  describe('conditions', () => {
    it('should not restart without dhcp', async() => {
      const plugin = wan(InterfaceBasePlugin, {dhcp: false});
      expect(await failChecks(plugin, 8)).to.deep.equal([]);
    });

    it('should not restart while the carrier is down', async() => {
      const plugin = wan(InterfaceBasePlugin, {carrier: '0'});
      expect(await failChecks(plugin, 8)).to.deep.equal([]);
    });

    it('should not restart on a passed check', async() => {
      const plugin = wan(InterfaceBasePlugin);
      for (let i = 0; i < 8; i++) {
        plugin.onEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: plugin.name, active: true, failures: []}));
        await flush();
      }
      expect(plugin.restarts).to.deep.equal([]);
    });

    it('should restart when the gateway is unreachable, whatever the routing plugin lists', async() => {
      const plugin = wan(InterfaceBasePlugin, {reachable: false});
      expect(await failChecks(plugin, 4)).to.deep.equal([4]);
    });

    it('should restart when the gateway is reachable and no WAN is active', async() => {
      installRouting([]);
      const plugin = wan(InterfaceBasePlugin, {reachable: true});
      expect(await failChecks(plugin, 4)).to.deep.equal([4]);
    });

    it('should not restart when the gateway is reachable and a WAN is active', async() => {
      installRouting([{}]);
      const plugin = wan(InterfaceBasePlugin, {reachable: true});
      expect(await failChecks(plugin, 8)).to.deep.equal([]);
    });

    it('should hand the check payload to the rule, once per backoff step', async() => {
      const plugin = wan(InterfaceBasePlugin);
      const seen = [];
      plugin.needDhcpRestart = async (wanCheck) => { seen.push(wanCheck); return false; };
      await failChecks(plugin, 8);
      expect(seen.length).to.equal(2);
      expect(seen[0].intf).to.equal('wan0');
      expect(seen[0].active).to.equal(false);
    });

    it('should not stop the event handler when the rule rejects', async() => {
      const plugin = wan(InterfaceBasePlugin);
      plugin.needDhcpRestart = async () => { throw new Error('boom'); };
      expect(await failChecks(plugin, 8)).to.deep.equal([]);
      expect(plugin._wanConnState.failureCount).to.equal(8);
    });
  });

  describe('ping signal of the wan check', () => {
    const TARGETS = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
    const probe = (ip) => `-i 1 ${ip} |`;

    // a WAN whose pings answer as set, one number of received packets per target; nothing else is probed
    function checked(replies, {carrier = true, pingTestEnabled = true} = {}) {
      stub.reset();
      TARGETS.forEach((ip, i) => stub.outputFor(probe(ip), `${replies[i]}\n`));
      const plugin = stub.build(InterfaceBasePlugin, 'wan0', {meta: {type: 'wan'}, enabled: true, dhcp: true,
        extra: {pingTestEnabled, dnsTestEnabled: false}});
      plugin.readyToConnect = async () => carrier;
      plugin.carrierState = async () => carrier ? '1' : '0';
      plugin.operstateState = async () => carrier ? 'up' : 'down';
      plugin._getRtId = async () => 100;
      plugin._checkWanStatusByConntrack = async () => false;
      return plugin.checkWanConnectivity();
    }

    it('should be true when every target answers', async() => {
      const result = await checked([8, 8, 8]);
      expect(result.pingReplied).to.equal(true);
      expect(result.active).to.equal(true);
    });

    it('should be true when only one target answers a single probe', async() => {
      const result = await checked([0, 1, 0]);
      expect(result.pingReplied).to.equal(true);
      expect(result.active).to.equal(false);
    });

    it('should be true when no target passes the success rate but some answer', async() => {
      const result = await checked([2, 2, 2]);
      expect(result.pingReplied).to.equal(true);
      expect(result.ping).to.equal(false);
    });

    it('should be false when no target answers any probe', async() => {
      const result = await checked([0, 0, 0]);
      expect(result.pingReplied).to.equal(false);
      expect(result.ping).to.equal(false);
    });

    it('should be null when the ping test is off', async() => {
      const result = await checked([0, 0, 0], {pingTestEnabled: false});
      expect(result.pingReplied).to.equal(null);
      expect(stub.matching('ping')).to.deep.equal([]);
    });

    it('should be null when the interface is not ready to connect', async() => {
      const result = await checked([0, 0, 0], {carrier: false});
      expect(result.pingReplied).to.equal(null);
      expect(result.carrier).to.equal(false);
      expect(stub.matching('ping')).to.deep.equal([]);
    });
  });

  describe('wan types', () => {
    it('should leave the rule of Ethernet and PPPoE WANs to the base class', () => {
      for (const Klass of [PhyInterfacePlugin, PPPoEInterfacePlugin])
        expect(Object.prototype.hasOwnProperty.call(Klass.prototype, 'needDhcpRestart')).to.equal(false);
    });

  });
});
