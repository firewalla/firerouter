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

// Off-box: a WAN's address change reapplies sshd and mDNS reflector only on that WAN, and the output SNAT rules
// are built from the WAN addresses alone

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const event = require('../../core/event.js');
const SSHDPlugin = stub.load(require.resolve('../../plugins/sshd/sshd_plugin.js'));
const MDNSReflectorPlugin = stub.load(require.resolve('../../plugins/mdns_reflector/mdns_reflector_plugin.js'));
const RoutingPlugin = stub.load(require.resolve('../../plugins/routing/routing_plugin.js'));

describe('Test scope of a WAN address change', function() {
  const origSchedule = pl.scheduleReapply;
  beforeEach(() => {
    stub.reset();
    pl.scheduleReapply = () => {};
  });
  afterEach(() => {
    pl.scheduleReapply = origSchedule;
  });

  for (const [name, Plugin] of [["sshd", SSHDPlugin], ["mdns_reflector", MDNSReflectorPlugin]]) {
    it(`leaves ${name} on a VPN interface alone`, () => {
      const plugin = new Plugin("wg0");
      plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: "wlan0"}));
      expect(plugin.isReapplyNeeded()).to.equal(false);
    });

    it(`reapplies ${name} on the interface whose address changed`, () => {
      const plugin = new Plugin("br0");
      plugin.onEvent(event.buildEvent(event.EVENT_IP_CHANGE, {intf: "br0"}));
      expect(plugin.isReapplyNeeded()).to.equal(true);
    });
  }

  it('builds output SNAT rules from the WAN addresses without a full state', async() => {
    const routing = new RoutingPlugin("global");
    const wan = (name, ip4s) => ({plugin: {name, getIPv4Addresses: async () => ip4s, state: async () => { throw new Error("state called"); }}});
    routing._wanStatus = {eth1: wan("eth1", null), wlan0: wan("wlan0", ["192.168.143.83/24"])};
    await routing._refreshOutputSNATRules(4);
    expect(stub.matching("-F FR_OUTPUT_SNAT").length).to.equal(1);
    expect(stub.matching("-A FR_OUTPUT_SNAT -s 192.168.143.83 -o eth1 -j MASQUERADE").length).to.equal(1);
    expect(stub.matching("-A FR_OUTPUT_SNAT").length).to.equal(1);
  });
});
