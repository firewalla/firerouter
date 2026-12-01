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

// Off-box: a WireGuard interface reapplied only because routing changed moves its bind rule and keeps the tunnel

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const routing = require('../../util/routing.js');
const WireguardInterfacePlugin = stub.load(require.resolve('../../plugins/interface/wireguard_intf_plugin.js'));
const AmneziawgInterfacePlugin = stub.load(require.resolve('../../plugins/interface/amneziawg_intf_plugin.js'));

describe('Test WireGuard rebind on a WAN change', function() {
  const orig = {getPluginInstance: pl.getPluginInstance, createPolicyRoutingRule: routing.createPolicyRoutingRule,
    removePolicyRoutingRule: routing.removePolicyRoutingRule, createCustomizedRoutingTable: routing.createCustomizedRoutingTable};
  const config = {enabled: true, privateKey: "a".repeat(43) + "=", listenPort: 51820, ipv4: "10.0.0.1/24", peers: [], meta: {uuid: "u"}};
  let plugin;
  let activeWAN;
  let rules;

  beforeEach(() => {
    stub.reset();
    rules = [];
    activeWAN = "wlan0";
    routing.createPolicyRoutingRule = async (from, iif, table) => { rules.push(`add ${table}`); };
    routing.removePolicyRoutingRule = async (from, iif, table) => { rules.push(`del ${table}`); };
    routing.createCustomizedRoutingTable = async () => 100;
    const routingPlugin = {getActiveWANPlugins: () => [{name: activeWAN}], getPrimaryWANPlugin: () => ({name: "eth0"}),
      subscribers: [], hasSubscriber: () => false};
    pl.getPluginInstance = (category) => category === "routing" ? routingPlugin : null;
    plugin = new WireguardInterfacePlugin("wg0");
    plugin.subscribeChangeFrom = () => {};
    plugin.isInterfacePresent = async () => true;
    plugin.networkConfig = JSON.parse(JSON.stringify(config));
    plugin._appliedConfig = JSON.parse(JSON.stringify(config));
    plugin._bindIntf = "eth1";
  });
  afterEach(() => {
    Object.assign(pl, {getPluginInstance: orig.getPluginInstance});
    Object.assign(routing, {createPolicyRoutingRule: orig.createPolicyRoutingRule, removePolicyRoutingRule: orig.removePolicyRoutingRule,
      createCustomizedRoutingTable: orig.createCustomizedRoutingTable});
  });

  it('moves only the bind rule to the new active WAN', async() => {
    expect(plugin.isFlushNeeded(JSON.parse(JSON.stringify(config)))).to.equal(false);
    await plugin.apply();
    expect(rules).to.eql(["del eth1_default", "del eth1_default", "add wlan0_default", "add wlan0_default"]);
    expect(plugin._bindIntf).to.equal("wlan0");
    expect(stub.matching("ip link").length).to.equal(0);
    expect(stub.matching("iptables").length).to.equal(0);
  });

  it('does nothing when the bind stays on the same WAN', async() => {
    activeWAN = "eth1";
    await plugin.apply();
    expect(rules).to.eql([]);
    expect(stub.calls.length).to.equal(0);
  });

  it('rebuilds for a change of its own config, a configured bindIntf or an autonomous interface', () => {
    expect(plugin.isFlushNeeded(Object.assign({}, config, {listenPort: 51821}))).to.equal(true);
    plugin._appliedConfig.bindIntf = "eth1";
    expect(plugin.isFlushNeeded(Object.assign({}, config, {bindIntf: "eth1"}))).to.equal(true);
    plugin._appliedConfig = Object.assign({}, config, {autonomous: true});
    expect(plugin.isFlushNeeded(Object.assign({}, config, {autonomous: true}))).to.equal(true);
  });

  it('skips the flush of an unchanged AmneziaWG interface too, and flushes it for a change of its own config', () => {
    const awg = new AmneziawgInterfacePlugin("awg0");
    awg._appliedConfig = JSON.parse(JSON.stringify(config));
    expect(awg.isFlushNeeded(JSON.parse(JSON.stringify(config)))).to.equal(false);
    expect(awg.isFlushNeeded(Object.assign({}, config, {jc: 5}))).to.equal(true);
  });

  it('rebuilds after a restart of firerouter or a flush', () => {
    delete plugin._appliedConfig;
    expect(plugin.isFlushNeeded(JSON.parse(JSON.stringify(config)))).to.equal(true);
  });
});
