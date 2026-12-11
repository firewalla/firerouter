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

'use strict'

const path = require('path');
// plugin_loader reads config/config.json from here, so this also runs off-device
process.env.FIREROUTER_HOME = process.env.FIREROUTER_HOME || path.resolve(__dirname, '../..');

const expect = require('chai').expect;
const _ = require('lodash');
const pl = require('../../plugins/plugin_loader.js');
const ncm = require('../../core/network_config_mgr.js');

describe('Test manual WAN connectivity check', function() {
  const origGetPluginInstance = pl.getPluginInstance;
  let propagated;
  let local;
  let active;

  beforeEach(() => {
    propagated = [];
    local = [];
    active = true;
    const intfPlugin = {
      isWAN: () => true,
      checkWanConnectivity: async () => ({active, carrier: false}),
      onEvent: (e) => local.push(e),
      propagateEvent: (e) => propagated.push(e),
    };
    pl.getPluginInstance = (category, name) => category === "interface" && name === "wlan0" ? intfPlugin : null;
  });
  afterEach(() => {
    pl.getPluginInstance = origGetPluginInstance;
  });

  it('should propagate a passed check to the subscribers of the WAN, the routing plugin among them', async () => {
    await ncm.checkWanConnectivity("wlan0", {});
    expect(local).to.eql([]);
    expect(propagated.length).to.equal(1);
    expect(propagated[0].type).to.equal("wan_conn_check");
    expect(propagated[0].payload).to.include({intf: "wlan0", active: true, forceState: true});
  });

  it('should not send any event for a failed check', async () => {
    active = false;
    await ncm.checkWanConnectivity("wlan0", {});
    expect(local).to.eql([]);
    expect(propagated).to.eql([]);
  });

  describe('reuse of a live check that just passed', function() {
    let intfPlugin, checks, result, http;
    const origNow = ncm._now;
    let now;

    beforeEach(() => {
      now = 1000000;
      ncm._now = () => now;
      checks = 0;
      result = {active: true, carrier: true, failures: []};
      http = {statusCode: 200, expectedCode: 200, redirectURL: "", contentMismatch: false};
      ncm._livePass = {};
      ncm._otherChecks = {};
      ncm._runningChecks = {};
      intfPlugin = {
        isWAN: () => true,
        networkConfig: {dhcp: true},
        stateChangeCount: 1,
        ip4s: ["192.0.2.10/24"],
        getIPv4Addresses: async () => intfPlugin.ip4s,
        ready: true,
        isReady: () => intfPlugin.ready,
        checkWanConnectivity: async () => { checks++; return _.cloneDeep(result); },
        checkHttpStatus: async () => _.cloneDeep(http),
        onEvent: () => {},
        propagateEvent: () => {},
      };
      pl.getPluginInstance = (category, name) => category === "interface" && name === "wlan0" ? intfPlugin : null;
    });
    afterEach(() => {
      ncm._now = origNow;
      ncm._livePass = {};
    });

    it('should take a check that passed less than 10s ago', async () => {
      await ncm._liveCheckWan("wlan0");
      now += 9000;
      const second = await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(1);
      expect(second).to.include({active: true});
      now += 2000;
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(2);
    });

    it('should check again once the WAN changed or is no longer ready', async () => {
      const changes = [
        () => { intfPlugin.networkConfig = {dhcp: false}; },
        () => { intfPlugin.stateChangeCount++; },
        // a lease that expired, no event
        () => { intfPlugin.ip4s = null; },
        () => { intfPlugin.ready = false; },
      ];
      for (const change of changes) {
        ncm._livePass = {};
        intfPlugin.ip4s = ["192.0.2.10/24"];
        intfPlugin.ready = true;
        checks = 0;
        await ncm._liveCheckWan("wlan0");
        change();
        await ncm._liveCheckWan("wlan0");
        expect(checks, change.toString()).to.equal(2);
      }
    });

    it('should take a check across a reapply that configured the WAN again with an equal config', async () => {
      await ncm._liveCheckWan("wlan0");
      intfPlugin.networkConfig = _.cloneDeep(intfPlugin.networkConfig);
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(1);
    });

    it('should join a check of the WAN that is running, unless the WAN changed since it started', async () => {
      let release;
      const gate = new Promise(resolve => release = resolve);
      intfPlugin.checkWanConnectivity = async () => { checks++; await gate; return _.cloneDeep(result); };
      const first = ncm._liveCheckWan("wlan0");
      const second = ncm._liveCheckWan("wlan0");
      await new Promise(resolve => setImmediate(resolve));
      intfPlugin.stateChangeCount++;
      const third = ncm._liveCheckWan("wlan0");
      await new Promise(resolve => setImmediate(resolve));
      release();
      const results = await Promise.all([first, second, third]);
      expect(checks).to.equal(2);
      expect(results.every(r => r.active)).to.equal(true);
    });

    it('should see a change counted while it looks up the addresses', async () => {
      await ncm._liveCheckWan("wlan0");
      // e.g. the periodic check finds a portal meanwhile
      intfPlugin.getIPv4Addresses = async () => { intfPlugin.stateChangeCount++; return intfPlugin.ip4s; };
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(2);
    });

    it('should not take a check of an instance the WAN was created again as', async () => {
      await ncm._liveCheckWan("wlan0");
      intfPlugin = Object.assign({}, intfPlugin);
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(2);
    });

    it('should not take a check from a time ahead of the clock', async () => {
      await ncm._liveCheckWan("wlan0");
      now -= 60000;
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(2);
    });

    it('should not take a check after a check of the interface by anyone found a captive portal', async () => {
      await ncm._liveCheckWan("wlan0");
      // e.g. the periodic check, it counts it on the interface
      intfPlugin.stateChangeCount++;
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(2);
    });

    it('should join, after the lease of a new uplink, a check that started waiting for it too', async () => {
      let awaiting = 1;
      intfPlugin.isAwaitingLease = async () => awaiting-- > 0;
      let release;
      const gate = new Promise(resolve => release = resolve);
      intfPlugin.checkWanConnectivity = async () => { checks++; await gate; return _.cloneDeep(result); };
      // the app's check asks while the lease is awaited, the lease then changes the state of the WAN
      const app = ncm._liveCheckWan("wlan0");
      await new Promise(resolve => setTimeout(resolve, 500));
      intfPlugin.stateChangeCount++;
      // the check after the switch, once the lease is there
      await new Promise(resolve => setTimeout(resolve, 700));
      const switched = ncm._liveCheckWan("wlan0");
      await new Promise(resolve => setImmediate(resolve));
      release();
      await Promise.all([app, switched]);
      expect(checks).to.equal(1);
    });

    it('should wait for the lease of a new uplink also while another WAN is ready', async () => {
      let asked = 0;
      // another WAN is ready: the general wait is over, the one of the new uplink not
      intfPlugin.isAwaitingLease = async () => false;
      intfPlugin.isAwaitingNewUplinkLease = async () => asked++ < 1;
      await ncm._liveCheckWan("wlan0");
      expect(asked).to.equal(2);
    });

    it('should not wait for the lease again in the check once the deadline it shares has passed', async () => {
      let asked = 0;
      intfPlugin.isAwaitingLease = async () => { asked++; return true; };
      const started = Date.now();
      await ncm.checkWanConnectivity("wlan0", {}, Date.now() - 1);
      expect(Date.now() - started).to.be.below(500);
      expect(asked).to.equal(0);
    });

    it('should not take a check that failed', async () => {
      result = {active: true, carrier: true, failures: [{type: "http"}]};
      await ncm._liveCheckWan("wlan0");
      await ncm._liveCheckWan("wlan0");
      result = {active: false, carrier: true, failures: [{type: "ping"}]};
      await ncm._liveCheckWan("wlan0");
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(4);
    });

    it('should not take a check that found a captive portal or got no http answer', async () => {
      for (const portal of [{statusCode: 302, expectedCode: 200, redirectURL: "http://portal/login"},
        {statusCode: 302, expectedCode: 200, redirectURL: "http://captive.firewalla.com", contentMismatch: true}, null]) {
        ncm._livePass = {};
        checks = 0;
        http = portal;
        await ncm._liveCheckWan("wlan0");
        await ncm._liveCheckWan("wlan0");
        expect(checks, JSON.stringify(portal)).to.equal(2);
      }
      // logged in: the pass is taken again until the portal is back
      http = {statusCode: 200, expectedCode: 200, redirectURL: "", contentMismatch: false};
      checks = 0;
      await ncm._liveCheckWan("wlan0");
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(1);
      http = {statusCode: 302, expectedCode: 200, redirectURL: "http://portal/login"};
      await ncm.checkWanConnectivity("wlan0", {});
      const after = await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(3);
      expect(after.http.statusCode).to.equal(302);
    });

    it('should check again after a failed check of the WAN asked for elsewhere', async () => {
      await ncm._liveCheckWan("wlan0");
      result = {active: false, carrier: true, failures: [{type: "ping"}]};
      await ncm.checkWanConnectivity("wlan0", {});
      result = {active: true, carrier: true, failures: []};
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(3);
    });

    it('should not take a check during which the WAN changed', async () => {
      intfPlugin.checkWanConnectivity = async () => { checks++; intfPlugin.stateChangeCount++; return _.cloneDeep(result); };
      await ncm._liveCheckWan("wlan0");
      await ncm._liveCheckWan("wlan0");
      expect(checks).to.equal(2);
    });
  });

  describe('state changes an interface counts', function() {
    const InterfaceBasePlugin = require('../../plugins/interface/intf_base_plugin.js');
    const event = require('../../core/event.js');

    it('should count the events of its link, uplink, address and DNS and a check with failures', () => {
      const plugin = new InterfaceBasePlugin("wlan0");
      plugin.onEvent = () => {};
      const count = () => plugin.stateChangeCount || 0;
      plugin.propagateEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: "wlan0", active: true, forceState: true}));
      expect(count()).to.equal(0);
      for (const type of [event.EVENT_WPA_DISCONNECTED, event.EVENT_WPA_CONNECTED, event.EVENT_IP_CHANGE, event.EVENT_IF_DOWN,
        event.EVENT_DNS6_CHANGE])
        plugin.propagateEvent(event.buildEvent(type, {intf: "wlan0"}));
      plugin.propagateEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: "wlan0", active: false}));
      plugin.propagateEvent(event.buildEvent(event.EVENT_WAN_CONN_CHECK, {intf: "wlan0", active: true, failures: [{type: "http"}]}));
      expect(count()).to.equal(7);
    });

    it('should count those of the interface it is set up on, e.g. the link of a pppoe', () => {
      const eth = new InterfaceBasePlugin("eth1");
      const pppoe = new InterfaceBasePlugin("pppoe0");
      eth.onEvent = pppoe.onEvent = () => {};
      eth.changeSubscribers.push(pppoe);
      eth.propagateEvent(event.buildEvent(event.EVENT_IF_DOWN, {intf: "eth1"}));
      expect(pppoe.stateChangeCount).to.equal(1);
    });
  });
});
