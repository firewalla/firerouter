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

// Off-box suite for the wlan interface plugin: the wpa_cli commands it issues, recorded instead of run.

const chai = require('chai');
const expect = chai.expect;

const stub = require('./stub_exec.js');
// util/routing.js captures exec when it is required, so load it again under the stub with the
// routing plugin, then drop it so the suites that run later get the real one
const routingPath = require.resolve('../../util/routing.js');
delete require.cache[routingPath];
const WLANInterfacePlugin = stub.load(require.resolve('../../plugins/interface/wlan_intf_plugin.js'));
const RoutingPlugin = stub.load(require.resolve('../../plugins/routing/routing_plugin.js'));
delete require.cache[routingPath];
const pl = require('../../plugins/plugin_loader.js');
const event = require('../../core/event.js');

const origGetPluginInstance = pl.getPluginInstance;

const STATUS = '-i wlan0 status';
const SCAN = '-i wlan0 scan';

// the scans a plugin issued, with the control socket they went to
const scans = () => stub.matching(SCAN);

function wlanWan(ready) {
  const plugin = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'wan'}, enabled: true, wpaSupplicant: {}});
  plugin._wanConnState = {ready, successCount: 0, failureCount: 0};
  return plugin;
}

// the other WANs the global routing plugin lists, besides the wlan one
function routingWith(wans) {
  return {getAllWANPlugins: () => wans.map(ready => ({isReady: () => ready}))};
}

function installRouting(routing) {
  pl.getPluginInstance = (category, name) => category === 'routing' && name === 'global' ? routing : undefined;
}

function wanCheck(plugin, active) {
  plugin.onEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: plugin.name, active, failures: []}));
}

// the event handler fires onWanCheckFailed and does not wait for it, keep its promises to wait on them
function trackHook(plugin) {
  const started = [];
  const hook = plugin.onWanCheckFailed;
  plugin.onWanCheckFailed = function() {
    const p = hook.apply(this, arguments);
    started.push(p);
    return p;
  };
  return () => Promise.allSettled(started);
}

describe('Test wlan interface plugin', function() {
  this.timeout(30000);

  beforeEach(() => {
    stub.reset();
    stub.outputFor(STATUS, 'wpa_state=DISCONNECTED\n');
    stub.outputFor(SCAN, 'OK\n');
    installRouting(routingWith([false]));
  });

  after(() => {
    pl.getPluginInstance = origGetPluginInstance;
  });

  describe('execWpaCli', () => {
    it('should build the wpa_cli command from the interface, the control directory and the arguments', async() => {
      await WLANInterfacePlugin.execWpaCli('wlan0', '/run/ctl/wlan0', ['set_network', '0', 'ssid', 'two words']);
      // the platform may run its own commands to find the wpa_cli binary
      const wpaCli = stub.matching(' -i wlan0 ');
      expect(wpaCli.length).to.equal(1);
      expect(wpaCli[0]).to.match(/^sudo \S*wpa_cli -p \/run\/ctl\/wlan0 -i wlan0 set_network 0 ssid two words$/);
    });

    it('should read the status of a wan from its wpa_supplicant control socket', async() => {
      const status = await wlanWan(false).getWpaStatus();
      expect(status.wpa_state).to.equal('DISCONNECTED');
      expect(stub.matching(STATUS)[0]).to.match(/ -p \S+\/wpa_supplicant\/wlan0 -i wlan0 status$/);
    });
  });

  describe('scan while no WAN is ready', () => {
    it('should scan on its own control socket', async() => {
      await wlanWan(false).onWanCheckFailed();
      expect(scans().length).to.equal(1);
      expect(scans()[0]).to.match(/^sudo \S*wpa_cli -p \S+\/wpa_supplicant\/wlan0 -i wlan0 scan$/);
    });

    // after "stopping automatic scanning" the wpa_supplicant of an Orange stays in SCANNING
    for (const state of ['SCANNING', 'DISCONNECTED', 'INACTIVE', 'INTERFACE_DISABLED']) {
      it(`should scan in wpa_state ${state}`, async() => {
        stub.outputFor(STATUS, `wpa_state=${state}\n`);
        await wlanWan(false).onWanCheckFailed();
        expect(scans().length).to.equal(1);
      });
    }

    it('should scan when wpa_state cannot be read', async() => {
      stub.failOn(STATUS);
      await wlanWan(false).onWanCheckFailed();
      expect(scans().length).to.equal(1);
    });

    for (const state of ['COMPLETED', 'AUTHENTICATING', 'ASSOCIATING', 'ASSOCIATED', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE']) {
      it(`should not scan in wpa_state ${state}`, async() => {
        stub.outputFor(STATUS, `wpa_state=${state}\n`);
        await wlanWan(false).onWanCheckFailed();
        expect(stub.matching(STATUS).length).to.equal(1);
        expect(scans()).to.deep.equal([]);
      });
    }

    it('should neither call wpa_cli nor log an error for a wan without a wpaSupplicant block', async() => {
      const plugin = wlanWan(false);
      delete plugin.networkConfig.wpaSupplicant;
      const errors = [];
      plugin.log = {info: () => {}, warn: () => {}, debug: () => {}, error: (...args) => errors.push(args)};
      await plugin.onWanCheckFailed();
      expect(stub.calls).to.deep.equal([]);
      expect(errors).to.deep.equal([]);
    });

    it('should scan when wpaSupplicant is an empty object, it counts as configured', async() => {
      const plugin = wlanWan(false);
      expect(plugin.networkConfig.wpaSupplicant).to.deep.equal({});
      await plugin.onWanCheckFailed();
      expect(scans().length).to.equal(1);
    });

    it('should not scan when the wlan wan itself is ready', async() => {
      await wlanWan(true).onWanCheckFailed();
      expect(stub.calls).to.deep.equal([]);
    });

    it('should not scan while another wan is ready', async() => {
      installRouting(routingWith([false, true]));
      await wlanWan(false).onWanCheckFailed();
      expect(stub.calls).to.deep.equal([]);
    });

    it('should scan when the routing plugin is not there yet', async() => {
      installRouting(undefined);
      await wlanWan(false).onWanCheckFailed();
      expect(scans().length).to.equal(1);
    });

    it('should scan when the routing plugin has no wan list yet', async() => {
      installRouting({getAllWANPlugins: () => null});
      await wlanWan(false).onWanCheckFailed();
      expect(scans().length).to.equal(1);
    });

    it('should scan at most once a minute', async() => {
      const plugin = wlanWan(false);
      await plugin.onWanCheckFailed();
      await plugin.onWanCheckFailed();
      expect(scans().length).to.equal(1);
      expect(stub.matching(STATUS).length).to.equal(1);

      plugin._lastWpaScanTs -= 59 * 1000;
      await plugin.onWanCheckFailed();
      expect(scans().length).to.equal(1);

      plugin._lastWpaScanTs -= 2 * 1000;
      await plugin.onWanCheckFailed();
      expect(scans().length).to.equal(2);
    });

    it('should claim the minute before it reads wpa_state', async() => {
      const plugin = wlanWan(false);
      await Promise.all([plugin.onWanCheckFailed(), plugin.onWanCheckFailed(), plugin.onWanCheckFailed()]);
      expect(scans().length).to.equal(1);
    });

    it('should not read wpa_state again within the minute after a skip', async() => {
      stub.outputFor(STATUS, 'wpa_state=COMPLETED\n');
      const plugin = wlanWan(false);
      await plugin.onWanCheckFailed();
      await plugin.onWanCheckFailed();
      expect(stub.matching(STATUS).length).to.equal(1);
    });

    it('should reject when the scan fails, and scan again a minute later', async() => {
      stub.failOn(SCAN);
      const plugin = wlanWan(false);
      let error = null;
      await plugin.onWanCheckFailed().catch(err => { error = err; });
      expect(error).to.be.an('error');

      stub.reset();
      stub.outputFor(STATUS, 'wpa_state=SCANNING\n');
      plugin._lastWpaScanTs -= 61 * 1000;
      await plugin.onWanCheckFailed();
      expect(scans().length).to.equal(1);
    });
  });

  describe('wan connectivity check events', () => {
    function freshWan() {
      const plugin = wlanWan(true);
      plugin._wanConnState = {ready: true, successCount: 4, failureCount: 0};
      plugin.publishWANStateChange = async () => {};
      plugin.hooksDone = trackHook(plugin);
      return plugin;
    }

    it('should scan once the wan is not ready, not on the first failed check', async() => {
      const plugin = freshWan();
      wanCheck(plugin, false);
      await plugin.hooksDone();
      expect(plugin.isReady()).to.equal(true);
      expect(scans()).to.deep.equal([]);

      wanCheck(plugin, false);
      await plugin.hooksDone();
      expect(plugin.isReady()).to.equal(false);
      expect(scans().length).to.equal(1);
    });

    it('should not scan after a successful check', async() => {
      const plugin = freshWan();
      wanCheck(plugin, true);
      await plugin.hooksDone();
      expect(stub.calls).to.deep.equal([]);
    });

    it('should not throw out of the event handler when the scan fails', async() => {
      stub.failOn(SCAN);
      const plugin = freshWan();
      wanCheck(plugin, false);
      wanCheck(plugin, false);
      await plugin.hooksDone();
      expect(scans().length).to.equal(1);
    });

    it('should leave the other wan types alone', async() => {
      const InterfaceBasePlugin = Object.getPrototypeOf(WLANInterfacePlugin);
      const plugin = stub.build(InterfaceBasePlugin, 'eth0', {meta: {type: 'wan'}, enabled: true});
      plugin._wanConnState = {ready: true, successCount: 4, failureCount: 0};
      plugin.publishWANStateChange = async () => {};
      const hooksDone = trackHook(plugin);
      wanCheck(plugin, false);
      wanCheck(plugin, false);
      await hooksDone();
      expect(plugin.isReady()).to.equal(false);
      expect(stub.calls).to.deep.equal([]);
    });
  });

  // routing type single is the default when default.type is absent. a failed check clears ready there but
  // never the active flag, so the scan cannot wait for the active list to empty
  describe('single routing mode, the wlan wan is the only wan', () => {
    it('should scan after failed checks went through the interface and the routing handlers', async() => {
      const wlan = wlanWan(true);
      wlan._wanConnState = {ready: true, successCount: 4, failureCount: 0};
      wlan.publishWANStateChange = async () => {};
      const hooksDone = trackHook(wlan);

      const routing = stub.build(RoutingPlugin, 'global', {default: {}});
      routing.init({});
      routing.processWANConnChange = async () => {};
      routing.enrichWanStatus = async () => null;
      routing.scheduleApplyActiveGlobalDefaultRouting = () => {};
      routing._wanStatus = {wlan0: {seq: 0, ready: true, active: true, inUse: true, plugin: wlan}};
      pl.getPluginInstance = (category, name) => {
        if (category === 'interface' && name === 'wlan0')
          return wlan;
        if (category === 'routing' && name === 'global')
          return routing;
      };

      // the loader hands an event to the interface plugins first, then to the routing plugin
      const deliver = (active) => {
        const e = event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: 'wlan0', active, failures: []});
        wlan.onEvent(e);
        routing.onEvent(e);
      };

      deliver(false);
      await hooksDone();
      expect(scans()).to.deep.equal([]);

      deliver(false);
      await hooksDone();
      expect(routing._wanStatus.wlan0.ready).to.equal(false);
      expect(scans().length).to.equal(1);
    });
  });

  describe('networks a new config adds or changes', function() {
    const config = (networks) => ({meta: {type: 'wan'}, enabled: true, wpaSupplicant: {networks}});
    const ssids = (plugin) => plugin._changedNetworks.map(n => n.ssid);

    it('should report none on the first config', async() => {
      const plugin = new WLANInterfacePlugin('wlan0');
      await plugin.configure(config([{ssid: "home", priority: 0}]));
      expect(plugin._changedNetworks).to.eql([]);
    });
    it('should report the first network added to a config that had none', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'wan'}, enabled: true, wpaSupplicant: {}});
      await plugin.configure(config([{ssid: "venue", key_mgmt: "NONE"}]));
      expect(ssids(plugin)).to.eql(["venue"]);
    });
    it('should report a network added anywhere in the list', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home", priority: 0}, {ssid: "office", priority: 0}]));
      await plugin.configure(config([{ssid: "venue", priority: 0}, {ssid: "home", priority: 0}, {ssid: "office", priority: 0}]));
      expect(ssids(plugin)).to.eql(["venue"]);
    });
    it('should report a network whose settings changed, e.g. a new password', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home", psk: "a"}, {ssid: "venue", key_mgmt: "NONE"}]));
      await plugin.configure(config([{ssid: "home", psk: "b"}, {ssid: "venue", key_mgmt: "NONE"}]));
      expect(ssids(plugin)).to.eql(["home"]);
    });
    it('should report none when only other settings or the removal of a network changed', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home"}, {ssid: "venue"}]));
      const next = config([{ssid: "home"}]);
      next.wpaSupplicant.bgscan = "simple";
      await plugin.configure(next);
      expect(plugin._changedNetworks).to.eql([]);
    });
    it('should take a removed network for an uplink change, although it reports none', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home"}, {ssid: "venue"}]));
      await plugin.configure(config([{ssid: "venue"}]));
      expect(plugin._changedNetworks).to.eql([]);
      expect(plugin.takeUplinkChange()).to.equal(true);
      expect(plugin.takeUplinkChange()).to.equal(false);
    });
    it('should not take other settings for an uplink change', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home"}]));
      const next = config([{ssid: "home"}]);
      next.wpaSupplicant.bgscan = "simple";
      await plugin.configure(next);
      expect(plugin.takeUplinkChange()).to.equal(false);
    });
    it('should not throw on networks that are not a list', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home"}]));
      await plugin.configure(config({ssid: "venue"}));
      expect(plugin._changedNetworks).to.eql([]);
      await plugin.configure(config([{ssid: "home"}]));
      expect(ssids(plugin)).to.eql(["home"]);
    });
    it('should keep the result when configured again with the same config', async() => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config([{ssid: "home"}]));
      const next = config([{ssid: "home"}, {ssid: "venue"}]);
      await plugin.configure(next);
      await plugin.configure(next);
      expect(ssids(plugin)).to.eql(["venue"]);
    });
  });

  describe('address change for the check after a switch', function() {
    it('should note a new address once its DNS settings and routes are applied', () => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'lan'}, enabled: true});
      plugin.onLeaseChanged();
      expect(plugin.ipChangeTs).to.equal(undefined);
      const before = Date.now();
      plugin.onIpChangeApplied();
      expect(plugin.ipChangeTs).to.be.at.least(before);
    });
  });

  describe('lease of the uplink just joined', function() {
    it('should count a lease only from the client restarted after the join', () => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'wan'}, enabled: true, dhcp: true});
      plugin._awaitingLeaseSince = Date.now();
      plugin._dhclientRestartTs = plugin._awaitingLeaseSince - 1000;
      // the old client, before the restart
      expect(plugin.onLeaseChanged()).to.equal(false);
      expect(plugin._leaseTs).to.equal(undefined);
      plugin._dhclientRestartTs = plugin._awaitingLeaseSince + 10;
      // announced before that restart, though looked at after it
      expect(plugin.onLeaseChanged(plugin._dhclientRestartTs - 1)).to.equal(false);
      expect(plugin.onLeaseChanged(plugin._dhclientRestartTs + 1)).to.equal(true);
      expect(plugin._leaseTs).to.be.a('number');
      // no lease awaited, any lease counts
      delete plugin._awaitingLeaseSince;
      expect(plugin.onLeaseChanged()).to.equal(true);
    });
  });

  describe('dhclient of a Wi-Fi WAN', function() {
    it('should ask for a lease right away instead of first requesting the last address, on a WAN only', () => {
      const wan = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'wan'}, enabled: true, dhcp: true});
      expect(wan._getDHClientExtraStatements()).to.eql(["reboot 0;"]);
      const lan = stub.build(WLANInterfacePlugin, 'wlan1', {meta: {type: 'lan'}, enabled: true, ipv4: '192.0.2.1/24'});
      expect(lan._getDHClientExtraStatements()).to.eql([]);
    });
  });

  describe('lease awaited after the STA connected', function() {
    const wan = () => {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'wan'}, enabled: true, dhcp: true});
      plugin.flushIP = async () => {};
      plugin.applyIpSettings = async () => {};
      plugin.applyDnsSettings = async () => {};
      plugin.carrierState = async () => "1";
      return plugin;
    };

    it('should wait for a lease while connected and without an address', async() => {
      const plugin = wan();
      plugin.getIPv4Addresses = async () => null;
      plugin._awaitingLeaseSince = Date.now();
      expect(await plugin.isAwaitingLease()).to.equal(true);
    });
    it('should wait although the old uplink\'s address is still there', async() => {
      const plugin = wan();
      plugin._awaitingLeaseSince = Date.now();
      plugin.getIPv4Addresses = async () => ["192.168.133.83/24"];
      expect(await plugin.isAwaitingLease()).to.equal(true);
    });
    it('should not wait once the link is down or the wait is over', async() => {
      const plugin = wan();
      plugin._awaitingLeaseSince = Date.now();
      plugin.getIPv4Addresses = async () => null;
      plugin.carrierState = async () => "0";
      expect(await plugin.isAwaitingLease()).to.equal(false);
      plugin.carrierState = async () => "1";
      plugin._awaitingLeaseSince = Date.now() - 31000;
      expect(await plugin.isAwaitingLease()).to.equal(false);
    });
    it('should not wait while another WAN is ready, so traffic fails over to it', async() => {
      const plugin = wan();
      plugin.getIPv4Addresses = async () => null;
      plugin._awaitingLeaseSince = Date.now();
      pl.getPluginInstance = (category, name) => category === "routing"
        ? {getAllWANPlugins: () => [plugin, {name: "eth0", isReady: () => true}]} : origGetPluginInstance(category, name);
      try {
        expect(await plugin.isAwaitingLease()).to.equal(false);
      } finally {
        pl.getPluginInstance = origGetPluginInstance;
      }
    });
    it('should stop waiting once a new lease is applied, not on the late ip change of an old one or on the lease alone', () => {
      const plugin = wan();
      plugin._leaseTs = Date.now() - 5000;
      plugin._awaitingLeaseSince = Date.now();
      plugin.onIpChangeApplied();
      expect(plugin._awaitingLeaseSince).to.not.equal(undefined);
      // the client restarted for the new uplink
      plugin._dhclientRestartTs = Date.now();
      plugin.onLeaseChanged();
      expect(plugin._awaitingLeaseSince).to.not.equal(undefined);
      plugin.onIpChangeApplied();
      expect(plugin._awaitingLeaseSince).to.equal(undefined);
    });
  });
});
