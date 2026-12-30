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

// Off-box: a Wi-Fi WAN switched to another uplink is ready as a new WAN only while no other WAN is ready

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const RoutingPlugin = stub.load(require.resolve('../../plugins/routing/routing_plugin.js'));

describe('Test routing ready of a Wi-Fi WAN switched to another uplink', function() {
  let routing;
  let marked;

  let taken;
  const wlan = (uplinkChanged) => ({
    name: "wlan0",
    isInterfacePresent: async () => true,
    takeUplinkChange: () => { taken++; return uplinkChanged; },
    markReadyUntilChecked: () => { marked = true; },
    _publishChangeTo: () => {},
    _unpublishChangeTo: () => {},
  });
  const add = async (plugin, lastWanStatus) => {
    const wanStatus = {};
    await routing._addWanStatus(wanStatus, "wlan0", plugin, 1, lastWanStatus, [], false, false);
    return wanStatus.wlan0;
  };

  beforeEach(() => {
    stub.reset();
    marked = false;
    taken = 0;
    routing = new RoutingPlugin("global");
  });

  it('takes the new uplink as ready while no other WAN is ready', async() => {
    const status = await add(wlan(true), {wlan0: {seq: 1, ready: false, active: false}, eth1: {seq: 0, ready: false}});
    expect(status.ready).to.equal(true);
    expect(status.untested).to.equal(true);
    expect(marked).to.equal(true);
  });

  it('waits for the first check while a wired WAN is ready', async() => {
    const status = await add(wlan(true), {wlan0: {seq: 1, ready: false, active: false}, eth1: {seq: 0, ready: true, active: true}});
    expect(status.ready).to.equal(false);
    expect(marked).to.equal(false);
  });

  it('keeps the ready of an uplink that did not change', async() => {
    const status = await add(wlan(false), {wlan0: {seq: 1, ready: false, active: false}});
    expect(status.ready).to.equal(false);
    expect(marked).to.equal(false);
  });

  it('takes the uplink change while the WAN is ready too, so a later apply does not', async() => {
    const status = await add(wlan(true), {wlan0: {seq: 1, ready: true, active: true}});
    expect(status.ready).to.equal(true);
    expect(taken).to.equal(1);
    expect(marked).to.equal(false);
  });
});
