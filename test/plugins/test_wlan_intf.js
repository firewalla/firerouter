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

  // the dhcp client restart of a failed wan check follows the ping result, the other WANs and whether the gateway has an ARP entry,
// which the cases stub as one flag
  describe('dhcp restart on failed wan checks', () => {
    const origAcquireApplyLock = pl.acquireApplyLock;
    before(() => { pl.acquireApplyLock = async () => {}; });
    after(() => { pl.acquireApplyLock = origAcquireApplyLock; });

    // a ready dhcp Wi-Fi WAN. otherWans: readiness of the other WANs the routing plugin lists. ip4s: the addresses on
    // the interface. reachable: the gateway has an ARP entry
    function dhcpWan({otherWans = [], ip4s = ['10.0.0.2/24'], reachable = false} = {}) {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', {meta: {type: 'wan'}, enabled: true, dhcp: true});
      plugin._wanConnState = {ready: true, successCount: 4, failureCount: 0};
      plugin.publishWANStateChange = async () => {};
      plugin.carrierState = async () => '1';
      plugin.getIPv4Addresses = async () => ip4s;
      plugin.gatewayReachable = async () => reachable;
      plugin.restarts = [];
      plugin.renewDHCPLease = async () => {
        plugin.restarts.push(plugin._wanConnState.failureCount);
        return {};
      };
      installRouting({getAllWANPlugins: () => [plugin, ...otherWans.map(ready => ({isReady: () => ready}))]});
      return plugin;
    }

    const flush = () => new Promise(resolve => setTimeout(resolve, 2));

    // n failed checks in a row; returns the numbers of the checks that restarted the client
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

    const unready = (plugin) => { plugin._wanConnState.ready = false; return plugin; };

    describe('rule', () => {
      it('should restart on zero ping replies while no WAN is ready and the gateway is unreachable', async() => {
        const plugin = unready(dhcpWan());
        expect(await plugin.needDhcpRestart({pingReplied: false})).to.equal(true);
      });

      it('should not restart on zero ping replies while the gateway is reachable', async() => {
        const plugin = unready(dhcpWan({reachable: true}));
        expect(await plugin.needDhcpRestart({pingReplied: false})).to.equal(false);
        expect(await plugin.needDhcpRestart({pingReplied: null})).to.equal(false);
      });

      it('should restart on zero ping replies in single mode where the routing active list still holds the failed WAN', async() => {
        const plugin = unready(dhcpWan());
        installRouting({getAllWANPlugins: () => [plugin], getActiveWANPlugins: () => [plugin]});
        expect(await plugin.needDhcpRestart({pingReplied: false})).to.equal(true);
      });

      it('should not restart when some ping answered, whatever the DNS or HTTP result', async() => {
        const plugin = unready(dhcpWan());
        expect(await plugin.needDhcpRestart({pingReplied: true})).to.equal(false);
      });

      it('should not restart on zero ping replies while another WAN is ready', async() => {
        const plugin = unready(dhcpWan({otherWans: [false, true]}));
        expect(await plugin.needDhcpRestart({pingReplied: false})).to.equal(false);
      });

      it('should restart when no ping ran and the IPv4 address is gone', async() => {
        const plugin = unready(dhcpWan({ip4s: null}));
        expect(await plugin.needDhcpRestart({pingReplied: null})).to.equal(true);
        expect(await unready(dhcpWan({ip4s: []})).needDhcpRestart({pingReplied: null})).to.equal(true);
      });

      it('should not restart when no ping ran and the address is there', async() => {
        const plugin = unready(dhcpWan());
        expect(await plugin.needDhcpRestart({pingReplied: null})).to.equal(false);
      });

    });

    describe('failed checks', () => {
      it('should never restart while pings answer, however long DNS or HTTP fails', async() => {
        const plugin = dhcpWan();
        expect(await failChecks(plugin, 70, {pingReplied: true})).to.deep.equal([]);
        expect(plugin.isReady()).to.equal(false);
      });

      it('should restart at 4, 8, 16, 32, 64 and 128 on zero ping replies', async() => {
        const plugin = dhcpWan();
        expect(await failChecks(plugin, 130, {pingReplied: false})).to.deep.equal([4, 8, 16, 32, 64, 128]);
        expect(plugin.restarts).to.deep.equal([4, 8, 16, 32, 64, 128]);
      });

      it('should not restart a WAN forced up', async() => {
        const plugin = dhcpWan();
        expect(await failChecks(plugin, 8, {pingReplied: false, forceState: true})).to.deep.equal([]);
        expect(plugin.isReady()).to.equal(true);
      });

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
        // a check of this WAN itself still waits for it
        plugin.carrierState = async () => "1";
        expect(await plugin.isAwaitingNewUplinkLease()).to.equal(true);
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

  describe('networks changed while wpa_supplicant runs', function() {
    const Plugin = require('../../plugins/plugin.js');
    const platform = require('../../platform/PlatformLoader.js').getPlatform();
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const TG = {psk: "secret123", ssid: "HomeNet", priority: 0};
    const SG = {ssid: "OfficeNet", key_mgmt: "WPA-EAP-SHA256", eap: "PEAP", identity: "user", password: "secret123", priority: 0};
    const origPrepare = platform.prepareWpaSupplicantStart;
    const origLock = pl.acquireApplyLock;
    const origSchedule = pl.scheduleReapply;
    const baseProto = Object.getPrototypeOf(WLANInterfacePlugin.prototype);
    const origBaseApply = baseProto.apply;
    let dir;
    let prepared;
    let locked;
    let rebuilt;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "wlan-append-"));
      prepared = [];
      locked = [];
      platform.prepareWpaSupplicantStart = async (intf, networks) => { prepared.push(networks.map(n => n.ssid)); };
      pl.acquireApplyLock = (func) => { locked.push(func); return Promise.resolve(); };
      pl.scheduleReapply = () => {};
      // the full apply of the interface, recorded with the networks it is to prepare for
      rebuilt = [];
      baseProto.apply = async function() { rebuilt.push(["apply", (this._changedNetworks || []).map(n => n.ssid)]); };
    });
    afterEach(() => {
      platform.prepareWpaSupplicantStart = origPrepare;
      pl.acquireApplyLock = origLock;
      pl.scheduleReapply = origSchedule;
      baseProto.apply = origBaseApply;
      for (const f of fs.readdirSync(dir))
        fs.unlinkSync(path.join(dir, f));
      fs.rmdirSync(dir);
    });
    const config = (networks, extra = {}) => Object.assign({meta: {type: 'wan', uuid: 'u'}, enabled: true, dhcp: true,
      wpaSupplicant: {networks}}, extra);
    // the plugin applied with networks, its config file in dir with one block per network as writeConfigFile writes it
    function applied(networks) {
      const plugin = stub.build(WLANInterfacePlugin, 'wlan0', config(networks));
      plugin._getWpaSupplicantConfigPath = () => path.join(dir, "wlan0.conf");
      plugin.flush = async () => { rebuilt.push(["flush"]); };
      plugin.writeConfigFile = async () => {
        const blocks = plugin.networkConfig.wpaSupplicant.networks.map(n =>
          `network={\n\tssid="${n.ssid}"\n\tpriority=0\n}\n`);
        fs.writeFileSync(plugin._getWpaSupplicantConfigPath(), ["ctrl_interface=DIR=/tmp"].concat(blocks).join("\n"));
      };
      return plugin;
    }
    // what the loader does with a changed config, up to the apply
    async function loaderApply(plugin, next) {
      plugin.propagateConfigChanged(plugin.getConfigChangeType(next));
      const flushed = plugin.isReapplyNeeded() && plugin.isFlushNeeded(next);
      await plugin.configure(next);
      if (plugin.isReapplyNeeded() && !flushed)
        await plugin.apply();
      plugin.propagateConfigChanged(Plugin.CHANGE_NONE);
      return flushed;
    }
    // wpa_supplicant gives the next id of its own to an added network
    function wpa(state, ids, addedId = ids.length) {
      stub.outputFor('-i wlan0 status', `wpa_state=${state}\n`);
      stub.outputFor('list_networks', ["network id / ssid / bssid / flags"].concat(ids.map(id => `${id}\tx\tany\t`)).join("\n"));
      stub.outputFor('add_network', String(addedId));
      stub.outputFor('set_network', "OK");
      stub.outputFor('enable_network', "OK");
      stub.outputFor('reconfigure', "OK");
    }

    it('takes a change of its networks as a change of its own, anything else as a full one', () => {
      const plugin = applied([TG]);
      // appended, reordered, removed, edited
      expect(plugin.getConfigChangeType(config([TG, SG]))).to.equal(Plugin.CHANGE_SELF);
      expect(plugin.getConfigChangeType(config([SG]))).to.equal(Plugin.CHANGE_SELF);
      expect(plugin.getConfigChangeType(config([]))).to.equal(Plugin.CHANGE_SELF);
      expect(plugin.getConfigChangeType(config([Object.assign({}, TG, {psk: "other"})]))).to.equal(Plugin.CHANGE_SELF);
      const two = applied([TG, SG]);
      expect(two.getConfigChangeType(config([SG, TG]))).to.equal(Plugin.CHANGE_SELF);
      // anything besides the networks
      expect(plugin.getConfigChangeType(config([TG, SG], {mtu: 1400}))).to.equal(Plugin.CHANGE_FULL);
      expect(plugin.getConfigChangeType(Object.assign(config([TG]), {wpaSupplicant: {networks: [TG], bgscan: "simple"}}))).to.equal(Plugin.CHANGE_FULL);
      expect(plugin.getConfigChangeType(config([TG], {enabled: false}))).to.equal(Plugin.CHANGE_FULL);
      const lanConfig = (networks) => Object.assign(config(networks), {meta: {type: 'lan'}, dhcp: false});
      const lan = stub.build(WLANInterfacePlugin, 'wlan0', lanConfig([TG]));
      expect(lan.getConfigChangeType(lanConfig([TG, SG]))).to.not.equal(Plugin.CHANGE_SELF);
    });

    it('does not pass a change of its own to what is set up on top of it', () => {
      const plugin = applied([TG]);
      const routing = {propagateConfigChanged: () => { throw new Error("propagated"); }};
      plugin.changeSubscribers.push(routing);
      plugin.propagateConfigChanged(Plugin.CHANGE_SELF);
      expect(plugin.isReapplyNeeded()).to.equal(true);
    });

    it('adds the appended networks to the running wpa_supplicant without a flush', async() => {
      const plugin = applied([TG]);
      wpa("COMPLETED", [0]);
      const flushed = await loaderApply(plugin, config([TG, SG]));
      expect(flushed).to.equal(false);
      expect(stub.matching('add_network').length).to.equal(1);
      expect(stub.matching('set_network 1 ssid "OfficeNet"').length).to.equal(1);
      expect(stub.matching('enable_network 1').length).to.equal(1);
      expect(stub.matching('systemctl').length).to.equal(0);
      expect(locked).to.have.lengthOf(0);
      expect(rebuilt).to.deep.equal([]);
      expect(plugin.takeUplinkChange()).to.equal(false);
      // connected, the switch the app sends next prepares the AP and the hold
      expect(prepared).to.deep.equal([]);
      expect(fs.readFileSync(path.join(dir, "wlan0.conf"), "utf8")).to.include('ssid="OfficeNet"');
    });

    it('prepares the platform first while not connected, as wpa_supplicant joins the network right away', async() => {
      const plugin = applied([TG]);
      wpa("SCANNING", [0]);
      await loaderApply(plugin, config([TG, SG]));
      expect(prepared).to.deep.equal([["OfficeNet"]]);
      expect(stub.matching('enable_network 1').length).to.equal(1);
    });

    it('appends to a wpa_supplicant that read its file again, its ids no longer follow the list', async() => {
      const plugin = applied([TG]);
      wpa("COMPLETED", [5], 6);
      const flushed = await loaderApply(plugin, config([TG, SG]));
      expect(flushed).to.equal(false);
      expect(stub.matching('reconfigure').length).to.equal(0);
      expect(stub.matching('set_network 6 ssid "OfficeNet"').length).to.equal(1);
      expect(stub.matching('enable_network 6').length).to.equal(1);
      expect(rebuilt).to.deep.equal([]);
    });

    it('has wpa_supplicant read the list again for any change but an append to the list it runs, without a flush', async() => {
      // removed, reordered, edited, and appended while it runs another network besides the list, e.g. one a switch added
      for (const [from, to, ids, changed] of [[[TG, SG], [SG], [0, 1], []], [[TG, SG], [SG, TG], [0, 1], []],
        [[TG], [Object.assign({}, TG, {psk: "other"})], [0], ["HomeNet"]], [[TG], [TG, SG], [3, 4], ["OfficeNet"]],
        [[TG], [TG, SG], [0, 1], ["OfficeNet"]]]) {
        stub.reset();
        locked.length = 0;
        rebuilt.length = 0;
        prepared.length = 0;
        const plugin = applied(from);
        const marked = [];
        plugin.changeSubscribers.push({propagateConfigChanged: (changeType) => marked.push(changeType)});
        wpa("COMPLETED", ids);
        const flushed = await loaderApply(plugin, config(to));
        const label = JSON.stringify([to.map(n => n.ssid), ids]);
        expect(flushed, label).to.equal(false);
        expect(stub.matching('reconfigure').length, label).to.equal(1);
        expect(stub.matching('add_network').length, label).to.equal(0);
        expect(rebuilt, label).to.deep.equal([]);
        expect(marked, label).to.deep.equal([]);
        expect(locked, label).to.have.lengthOf(0);
        // it joins by the new list right away, as at a start
        expect(prepared, label).to.deep.equal([changed]);
        const file = fs.readFileSync(path.join(dir, "wlan0.conf"), "utf8");
        expect(file.indexOf('ssid="OfficeNet"') !== -1, label).to.equal(to.some(n => n.ssid === "OfficeNet"));
      }
    });

    it('rebuilds itself in the same apply when wpa_supplicant is not running or refuses to read the list again', async() => {
      for (const [state, reconfigure] of [[null, "OK"], ["COMPLETED", "FAIL"]]) {
        stub.reset();
        locked.length = 0;
        rebuilt.length = 0;
        const plugin = applied([TG]);
        const marked = [];
        plugin.changeSubscribers.push({propagateConfigChanged: (changeType) => marked.push(changeType)});
        if (state)
          wpa(state, [0]);
        stub.outputFor('reconfigure', reconfigure);
        await loaderApply(plugin, config([SG]));
        expect(stub.matching('add_network').length).to.equal(0);
        // done before the save returns, so the switch that follows finds wpa_supplicant on the new list
        expect(rebuilt).to.deep.equal([["flush"], ["apply", ["OfficeNet"]]]);
        // what is set up on top of it only after this reapply, and the interface itself not again
        expect(marked).to.deep.equal([]);
        expect(locked).to.have.lengthOf(1);
        await locked[0]();
        expect(marked).to.deep.equal([Plugin.CHANGE_FULL]);
        expect(plugin.isReapplyNeeded()).to.equal(false);
        // left for the routing apply of the rebuild
        expect(plugin.takeUplinkChange()).to.equal(true);
      }
    });

    it('rebuilds itself in the same apply when wpa_supplicant refuses a setting', async() => {
      const plugin = applied([TG]);
      wpa("COMPLETED", [0]);
      stub.outputFor('set_network', "FAIL");
      await loaderApply(plugin, config([TG, SG]));
      expect(rebuilt).to.deep.equal([["flush"], ["apply", ["OfficeNet"]]]);
      expect(locked).to.have.lengthOf(1);
    });

    it('keeps the network values out of the log when wpa_cli fails on a setting', async() => {
      const plugin = applied([TG]);
      wpa("COMPLETED", [0]);
      const errors = [];
      plugin.log = Object.assign(Object.create(plugin.log), {error: (...args) => errors.push(args.join(" "))});
      const origExec = WLANInterfacePlugin.execWpaCli;
      // as a failed run reports itself: the command line in the message, the exit status in code
      WLANInterfacePlugin.execWpaCli = async (ifname, ctrlDir, args) => {
        if (args[0] === "set_network")
          throw Object.assign(new Error(`Command failed: wpa_cli ${args.join(" ")}`), {code: 255});
        return origExec(ifname, ctrlDir, args);
      };
      try {
        await loaderApply(plugin, config([TG, SG]));
      } finally {
        WLANInterfacePlugin.execWpaCli = origExec;
      }
      expect(errors.join("\n")).to.include("Failed to set ssid of network 1 on wlan0, wpa_cli exited with 255");
      expect(errors.join("\n")).to.not.include("OfficeNet");
      expect(rebuilt).to.deep.equal([["flush"], ["apply", ["OfficeNet"]]]);
    });

    it('takes the full change when one is pending besides the append', async() => {
      const plugin = applied([TG]);
      wpa("COMPLETED", [0]);
      plugin.propagateConfigChanged(Plugin.CHANGE_FULL);
      const flushed = await loaderApply(plugin, config([TG, SG]));
      expect(flushed).to.equal(true);
      expect(stub.matching('add_network').length).to.equal(0);
    });
  });
});
