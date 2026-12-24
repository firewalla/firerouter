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

const chai = require('chai');
const expect = chai.expect;

const stub = require('./stub_exec.js');

// A port that failed to probe is put back under its saved name by remap_eth_interfaces. It has to
// run after the platform reloads its ethernet driver, which drops the ports for a moment, and
// before the ports are configured or watched by name.
describe('Test phy interface plugin preparation', function(){
  this.timeout(30000);

  const REMAP = "remap_eth_interfaces";

  async function prepare(fail) {
    stub.reset();
    if (fail)
      stub.failOn(REMAP);
    const loader = require('../../platform/PlatformLoader.js');
    const order = [];
    const orig = loader.platform;
    // the plugin resolves the platform when it is required, so hand it the fake before loading it
    loader.platform = {
      overrideEthernetKernelModule: async () => order.push(["override", stub.calls.length]),
      configEthernet: async () => order.push(["config", stub.calls.length]),
      // no NTP hook to install, so preparePlugin does not touch the developer machine for it
      getNtpServiceName: () => null,
    };
    const resolved = require.resolve('../../plugins/interface/phy_intf_plugin.js');
    try {
      await stub.load(resolved).preparePlugin();
    } finally {
      loader.platform = orig;
      delete require.cache[resolved];
    }
    return order;
  }

  it('should remap between the driver override and the ethernet config', async() => {
    const order = await prepare(false);
    const remap = stub.calls.findIndex(c => c.includes(REMAP));
    expect(order).to.deep.equal([["override", 0], ["config", 1]]);
    expect(remap).to.equal(0);
    expect(stub.calls[remap]).to.include("platform/platform.sh");
  });

  it('should carry on preparing when the remap fails', async() => {
    const order = await prepare(true);
    expect(order.map(o => o[0])).to.deep.equal(["override", "config"]);
    expect(stub.matching("dhclient-exit-hooks.d")).to.not.be.empty;
  });
});
